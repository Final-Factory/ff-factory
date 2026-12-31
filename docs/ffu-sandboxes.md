# ffu sandboxes (w3764)

lothsahn, 2026-11-08: "Can we have a build cache that's stored and shared across workers or within workers so they don't
have to keep creating ffu stuff in temp? Can we have ffu sandboxes like final factory sandboxes but in a different folder?"

A worker on Final-Factory/ffu (the Rust engine) leases an **ffu slot**: a checkout with a cargo target that the last
worker left warm. Before this, every worker cloned ffu into its temp folder and built cold (221 s and 6.8 GB on BEAST,
measured), and the clean-up deleted the target when the worker stopped.

## Layout

Under the worker install folder (`FF_WORKER_ROOT`: `F:\ffw` on BEAST, `V:\ffw` on LothDesktop, `~/ffw` on macOS and Linux):

| Path | What |
|---|---|
| `ffu-sandboxes/repo` | one bare clone of ffu per machine, fetched under the looks' lock (`.look-lock`) by every `take` that gets a slot; a refused one only when judging a slot needs git, at most every 2 min (w7548, w10397) |
| `ffu-sandboxes/slot<N>/ffu` | the worker's checkout: a clone of its own that borrows the shared clone's objects (`.git/objects/info/alternates`), so a worker's commit writes only its slot (w5616, lease stage 2). A slot made before was a worktree of the shared clone and becomes a clone in place at its next reset, its branch and files kept |
| `ffu-sandboxes/slot<N>/target` | the slot's `CARGO_TARGET_DIR`, kept between workers. It sits outside the checkout, so a reset or a `git clean` never touches it |
| `ffu-sandboxes/slot<N>/.cargo/config.toml` | `[build] target-dir` naming the slot's target (w4258), written on every `take`: cargo reads config from the folders above where it runs, so a build in the checkout lands in the slot's target even in a shell without `CARGO_TARGET_DIR` |
| `ffu-sandboxes/slot<N>/.cargo/ffu-test-runner.ts` | FF Factory's cargo runner (w7904, `machine/ffuTestRunner.ts`), named in that `config.toml` and rewritten on every take and every daemon slot report (`ffu-slot list --json`): it records a worker's libtest results and times for the test history ([test-history.md](test-history.md#ffus-tests-w7904)) and runs every other binary untouched. Its node is the workers' (`slotRunnerNode`, w7946): `<root>\tools\node\node.exe` on Windows (no runner before it is in place), the shims' node on macOS and Linux (there the daemon's own); on Windows never the daemon's, which sits in its closed folder ("Access is denied" in every slot, LothDesktop 2026-12-03). A take warns when the config names a node that is missing or, on Windows, in the daemon's folder (`slotRunnerProblem`) |
| `ffu-sandboxes/slot<N>/bin` | where a script copies `ffu-server.exe` to run it (w5442): it has a firewall rule, a temp folder has none |
| `ffu-sandboxes/slots.json` | each slot's holder (the session id), branch and last use |
| `ffu-sandboxes/.lock` | a folder made atomically around every change, its `owner` naming the session and process; another worker takes it over at once when that process no longer runs, else after 15 min (w7548) |
| `ffu-sandboxes/.lock-line` | one ticket per contender for the lock (`<time>-<pid>`): the oldest whose process runs goes next (w7548) |
| `ffu-sandboxes/.look-lock`, `.look-line` | the same pair for a take's look: its fetch and its judging of the slots, outside `.lock` (w10397) |
| `ffu-sandboxes/.line-seen` | one small file per waiting session (`since=<ms> seen=<ms>`), stamped before and while its take waits for the lock, so a held lock costs nobody their place (w10397) |
| `ffu-sandboxes/.set-aside` | one small file per worker a slot is set aside for (`since=<ms> at=<ms> by=<project>`), whichever portal on the computer resumed it (w11593) |
| `ffu-sandboxes/.asleep` | one small file per worker asleep in the slot line (its place's time, its priority, when its portal last said so), written by its portal's daemon while linked, so its place outlives a restart, a move and the other portal's silence (w10397) |

The cargo registry, its index and git dependencies are one `CARGO_HOME` per machine, inside the install folder (w5501),
shared by every slot and every worker's cargo:

- **Where.** The daemon sets `CARGO_HOME=<root>/cache/cargo` in its own environment at start, so every agent, script and
  build it starts inherits it, and `ffu-slot take` (and `where`) also prints `export CARGO_HOME=...`. A `CARGO_HOME` the
  daemon's environment already gives inside the root stays where it is (LothDesktop's `V:/ffw/tools/cargo`), unless it
  sits in `daemon`, `secrets` or `ffu-runners`, which a fenced worker cannot write. Code: `machine/sharedCaches.ts`
  `workerCargoHome`, `machine/daemon.ts` (the start, before `rootEnv`), `machine/ffuSlots.ts` `envLines`.
- **Why.** On BEAST it used to be the person's `~/.cargo` on C:. A worker under the Windows Low-integrity fence cannot write
  there, so a `cargo fetch` of a crate not yet downloaded failed with "Access is denied (os error 5)" (measured
  2026-11-24, w5499); building with crates already fetched worked.
- **Writable under every fence.** `cache` is a root child: on Windows the daemon labels it Low with `(OI)(CI)`
  (`machine/lowIntegrity.ts` `lowTargets`), so `cache/cargo` and all cargo writes in it inherit Low; Linux Landlock and
  macOS Seatbelt open every root child except `daemon` and `secrets`. The daemon makes the folder before it labels or starts
  an agent.
- **Seeded, read only.** When the home moved (from `~/.cargo`, or a `CARGO_HOME` outside the root), the daemon copies in
  the background, once, what the old one has and the new one lacks: `registry/index`, `registry/cache` (the downloaded
  `.crate` files), `git/db` and `config.toml`/`config`. Not `bin` (the person's installed tools stay where `PATH` finds
  them), `registry/src` (cargo unpacks it again from the cache) or `credentials*` (a login). Each piece is copied into
  `cache/cargo/.seed` and renamed into place, so cargo never sees half of one; a piece cargo made first is kept and the copy
  dropped. The old home is only read: nothing on C: is written, moved or deleted. The daemon log says what it seeded
  (`cargo home: ...`). A seed that cannot read the old home is said there too; cargo then downloads (a cold fetch of ffu's
  crates: 22 s and 1.1 GB, measured on BEAST).
- **Not the runners'.** The ffu CI runners keep their own `<root>/ffu-runners/cargo` (Medium on Windows, not a worker's).
- `cargo install` now lands in `cache/cargo/bin`, which is not on `PATH`; tools a person installed before stay in the old
  home's `bin`, still on `PATH`.
- Tests: `server/cargoHome.test.ts`.

## Where an FFU worker works: a light agent folder (w5924)

An FFU request needs only an agent slot (`needs: agent`), so its worker starts in a **light agent folder** of its own
(`<sandbox_root>/agent-work/agentN`), not in a game sandbox: it takes no game sandbox from game work, and a computer whose
game sandboxes are all full still takes it while an agent slot is free. Its builds still go through an ffu slot below
(`ffu-slot take`), whose warm target is the point of this page. An FFU worker placed in a game sandbox before w5924 moves
to a light folder when it next resumes; its temp folder stays as it was. Details: [machines.md](machines.md), "Light agent
folders (w5924)".

## Use (a worker)

```sh
eval "$(ffu-slot take --branch my-branch)"   # sets FFU_SLOT, FFU_DIR, CARGO_TARGET_DIR, CARGO_HOME, unsets CARGO_INCREMENTAL, and cds into the checkout
cargo test --workspace --all-features --no-run
ffu-slot release                             # once the work is pushed, as its own command, before any clean-up (w10898, below)
ffu-slot leave                               # step out of the build slot line if you no longer need a slot (w11362)
ffu-slot list                                # every slot, its branch, and why it is or is not free
ffu-slot take --wait 9 --branch my-branch    # no slot free: wait up to 9 min for one (w5885)
ffu-slot sweep                               # free every slot a worker may take now, saving its holder's work first
eval "$(ffu-slot take --branch other-branch)" # a second checkout: its own slot and target beside the first (w5885)
eval "$(ffu-slot where --branch my-branch)"  # back to the slot on my-branch; plain `where` gives the one used last
ffu-slot release --branch other-branch       # give one back; plain `release` gives back every slot of yours with no work
ffu-slot release --slot slot2                # give back slot2 only
ffu-slot release --help                      # the usage; changes nothing (any subcommand, --help or -h)
```

**Release on its own, and a slot whose worker waits on CI frees itself** (w10898, lothsahn). On 2026-12-24 two m3 workers put
`ffu-slot release` in one command with an `rm` of their temp files. The delete needed approval, so the whole command was
refused, and both went to wait on CI with m3's two slots held. So:

- Workers are told to run `ffu-slot release` as a command of its own, before any clean-up, and a refused command that held one
  says in its answer that the slot is still held (`server/bashNudge.ts` nudgeMessage).
- The portal marks a session whose turn is over and whose every open request waits on CI (`SessionOwner.ciWait`,
  `server/resumable.ts` ciWaitGates). The daemon's next slot report (every 2 min) frees that session's slot, whether or not another worker asks,
  when all of it is pushed, nothing uses it, and it was unused for `FFU_SLOT_CI_WAIT_IDLE_MS` (2 min). The target stays warm,
  and the worker's next take gets the same slot back unless another took it.
- It stays held, under the older rules below, with uncommitted or unpushed work, with a process that names the slot, with a
  build the daemon holds paused (`quiet.json`), or when the process list cannot be read whole.
- Mixed versions: an older portal sends no mark and an older daemon ignores it, so the older rules hold.

Test: `server/w10898CiWaitRelease.test.ts`.

**Help and unknown flags change nothing** (w6977). `--help` or `-h` with any subcommand prints the usage on stderr and exits
0 before any state is read. A flag a subcommand does not take, a word where none is taken (`release slot2`), a value flag
with no value or a flag given twice exits 2, says why, and changes nothing. Before w6977 every unknown word was ignored, so
`ffu-slot release --help` on BEAST ran as a plain `release` and gave back both of a worker's slots (w6868). A plain
`release` that gives back more than one slot says so: `released slot1, slot2 (every slot you held; --slot <id> gives back
one)`. The tests (`machine/ffuSlotArgs.test.ts`) run on Linux (ci.yml), on Windows through the sh and .cmd shims
(windows.yml) and on macOS (worker-update.yml).

**One slot per branch** (w5885, lothsahn's note of 2026-11-26: "A worker with two checkouts may lease a second ffu slot,
one slot per checkout and per branch, when one is free. The worker's own hold never counts as 'another worker's'"). w5475's
worker held slot4 for its map branch; its Report a Bug branch could not build in slot4's target (two checkouts in one target
overwrite each other's crates) nor in its temp folder (w4258's guard), so it waited on its own slot while three slots sat
free. Now `take --branch <b>` on a branch none of your slots is on leases another free slot, up to `FFU_SLOTS_PER_WORKER`
(2, a guess: the case it came from, and low so one worker never takes a machine's four). With none free, or at that cap, a
slot of yours with no work switches to the branch, as before; when all of yours have work, take exits 4 naming your slots
as yours and the others by their real holders. The guards (`server/ffuTargetGuard.ts`, `server/strayWrite.ts`) open every
slot you hold. Test: `server/ffuSlots.test.ts`, "one worker, two branches".

`take` keeps the slot you already hold on that branch (with no `--branch`, the one you used last). Otherwise it picks a free slot: first one last used on your branch, then
one whose build output no other open request comes back to (its last holder's request is still open: w11639), then the one
used most recently (the warmest target), a slot with no work to save before one whose holder's work must be rescued. When
only a slot another open request comes back to is left, you get it and `take` says whose build output it holds.
It makes a new slot (a cold target) only when no slot is free. Exit 4 means no slot can be had now: all
of the computer's slots are held (its count: "How many slots a computer has" below), the drive has under 40 GB free, or (admission `on`, w8726, below) the disk cannot hold
the cold build the hand-over would start. Exit 3 is any other failure.

**No free slot: wait, never build elsewhere** (w5885, lothsahn: "Update instructions so workers block on those slots
instead of doing builds in temp directories to workaround and causing space issues"). Until w5885 the exit 3 message said
"Build in your temp folder this time (CARGO_TARGET_DIR="$TMPDIR/ffu-target")", and on LothDesktop on 2026-11-25 five
workers did (w5478, w5475, w5589, w5775, w5788; their transcripts), while 6d0f156a held slot1 all day doing Unity work.
Now a worker that gets exit 4 runs `ffu-slot take --wait <minutes> --branch <b>` (it looks every 30 s; keep it under the
Bash tool's 10 min), or calls `blocked_on` with `ffu_slot: true` and ends its turn ("Waiting asleep", w10898). It never builds ffu in `$TMPDIR`, a
clone or a worktree of its own. A light clone with no cargo build, for reading or a `git merge` only, is fine: it holds no
target (the disk cost was the targets: 15.4 GB in one worker's `$TMPDIR/ffu-target`, w3330).

**What a take's git may do under the lock** (w10397). On LothDesktop on 2026-12-23 one take held the lock from 10:41:34Z to about
10:54:35Z with 18 takes behind it. Its fetch had a 20 min limit, and the shared clone's refs and packs were rewritten meanwhile:
Git for Windows cannot run `gc --auto` in the background, so the fetch that starts it repacks the clone in the foreground. Now the
slots' git starts no automatic maintenance (`maintenance.auto=false`); the daemon runs it once a day outside the lock
(`machine/ffuRepoUpkeep.ts`). A call to GitHub never waits for a login and is stopped after 2 min (`NET_GIT_LIMIT_MS`, a guess).
When a fetch fails, a take that would be refused anyway goes on with the refs it has, the takes behind it do not try again for 2 min,
and a take that would get a slot does not get it on old commits: with `--wait` it looks again.

**A take looks outside the slots' lock** (w10397). After that fix refused takes still held `.lock` for 31 to 201 s on computers at
100% CPU (LothDesktop, BEAST, m5, 2026-12-23): fetching and judging every slot starts about 8 to 10 processes. A take now does that
under a second lock, `.look-lock`, one take at a time; when every slot is held it takes `.lock` only to write its place in line. A
take that can have a slot but whose refs are older than itself joins the line, lets `.lock` go, fetches under `.look-lock` and then
takes; a fetch another take began after it asked counts as its own. No process waits for one of the two locks while it holds the
other. Handing a slot over (checkout, reset, clean), releases and the daemon's sweep still run under `.lock`.
A take that is refused because every holder runs and uses its slot starts no git at all: no verdict read the refs, so nothing is
fetched (`refusalWithoutGit`). Before, such a look still checked the remote and fetched every 2 min: 180 s of a 192 s look on
LothDesktop at 100% CPU (2026-12-23), with the other takes' looks behind it.

**The line for a slot, and the lock** (w7548, lothsahn: waiters "served fairly", and "a cancelled wait must not leave the
lock held"). On LothDesktop on 2026-12-01 evening nine workers (w7508, w7515, w7518, w7524, w7526, w7539, w7540, w7542,
w7544; their transcripts) waited 30 to 60 min on four slots held by running workers. Three things made it worse than the
four slots alone:
- every `take`, refused ones included, fetched the shared clone and ran `git status` in each held checkout inside the
  lock, so with nine `take --wait` loops looking every 30 s on a CPU at 100% the lock was almost never free, and w7515's
  and w7539's takes gave up with exit 3 after the 10 min lock wait;
- the lock went to whichever contender's 2 s poll came first, so a repeat taker could win it every time;
- a take stopped inside the lock (TaskStop, Ctrl-C) ran no `finally`: w7540 found the lock left in its session's name
  and removed it by hand.

Now a refused take fetches at most every 2 min (`FETCH_FRESH_MS`) and reads a held checkout's git only when the verdict
needs it (not for a running holder that used its slot recently); contenders for the lock queue by ticket in
`.lock-line`, polling every 250 ms; a lock or ticket whose process no longer runs is dropped at once, and a ticket its contender has not rewritten for a
minute is dropped too (Windows soon reuses a pid, review w7552), but an empty or unreadable ticket, one caught mid-rewrite, is aged by
when the file last changed (w7548: dropping those made the waiter's next rewrite fail EPERM on Windows, where a file being deleted
cannot be opened); a ticket write, read or delete that fails EPERM, EBUSY or EACCES is tried again on the next poll; and `take --wait`
looks again after such an error on the lock or its line (5 in a row end it, said as a permissions problem; a lock folder that fails so for 20 polls in a row, 5 s, ends the take naming the code, and a lock whose owner file could not be written is removed at once, w7571), and
treats a lock still held after 10 min like a held slot and looks again within its own limit. 
A look that finds every slot held leaves its answer in `slots.json` `refused` (w10397, `machine/ffuSlotPlaces.ts`): for 60 s, while the
slots, their holders' state in the clean-up facts and the queue are as they were judged, a later look by a worker holding no slot and of
no higher priority gets the same answer without judging every slot again (some git runs per slot, under the looks' lock), and under the lease the daemon
answers a waiter so without starting a process. A look with a partial process list leaves no such answer. A command that held the lock 30 s
or more says so, and the daemon logs it (`held the slots' lock for`, or `looked at the slots for`, each with its slowest steps). When the daemon restarts under a `take`, `ffu-slot` asks again every 5 s for
up to 5 min, for what is left of its `--wait`; other commands, and a take whose deadline ran out, are not asked twice.
A refused worker goes in
line (`slots.json` `waiters`, by its request's priority and then by when it first asked, w8597): while it still asks (within 3 min, as `take --wait` does every
30 s), a freed slot goes to it before anyone who asked later (each waiter ahead is set aside one slot it could take, never one it
holds itself, review w7552), and a later take is refused with exit 4 naming who is
ahead. One that stopped asking (a wake_me check-in) holds nothing back but keeps its place for 30 min. A worker refused
at its own two-slot cap, or one that releases a slot, is not in line. `ffu-slot list` prints the line (`waiting`).
Back-to-back waits by one session keep its place: its entry stays while it asked within 3 min (test 'w7581: back-to-back
waits keep their place').

**A request's extra leg that waits for a build slot holds that slot only** (w10898). A leg queued for named computers keeps
room there from later work (`legHoldProblem`, w5860). An FFU leg holds the next free ffu build slot against later FFU work,
and an agent place only when it could start now: at most as many FFU legs as the computer has slots to take
(`ffuLegsStartable`), none while its disk or its slots take no new FFU worker. Pinned timed FFU legs hold the same
(`pinnedLegHold`). A computer that reports no slots counts every leg, as before. The hold still lapses after 30 min
(`LEG_HOLD_MS`), for a build slot counted from when the slot came free.

**When a computer counts as having a free ffu slot** (w10898). `ffuSlotFreeOf` includes the disk floor for a new FFU worker,
the test start_agent makes, so the capacity ping and the move offer below name no computer that start_agent refuses. The
portal looks at each slot report and each disk report, and wakes the dispatcher when both are there. An event that no longer
holds when the ping goes out is dropped, and the ping's "Room now" lists the computers that take no new FFU build. The
daemon tells its free disk whenever it moved over 1 GB since it last told it (`diskGuard`): before, it compared with its last look, so
a drive that filled by less than 1 GB a look was never told.

**Moving a long waiter to a free slot elsewhere** (w7581, lothsahn: move "ffu workers already queued for a slot to a
machine with a free one"). The slot report the daemon sends every 2 min (`ffu-slot list --json`) carries the line
(`waiters`: session, since, seen, branch). Every 60 s the portal (`server/ffuMove.ts` ffuMovePass, offers from
`ffuMoveOffers` in `shared/capacity.ts`) looks for a waiter in line 20 min or more (`FFU_MOVE_AFTER_MS`, the figure in
the request), seen within 30 min, holding no slot on any computer, whose worker is between turns with no pending permission and
open work and is still on the computer it waits on, while another online computer with an agent slot free (FFU work
needs no editor) reports a free ffu slot (every install pins the same Rust, so any computer that reports
slots has the toolchain). It then tells the dispatcher once per 20 min per worker (the mark goes only by age, so room flipping for a minute
does not repeat it, review w7587), each free slot to one waiter per pass (less the FFU workers placed there since its last report that hold none yet, w7622), naming `stop_agent <worker> move_to
"<computer>"`: that route (moveWorker) saves and pushes the branch, queues the requests there, and a new worker takes a
slot (once the computer has an agent seat for it: w7595's new worker on m5 waited about 8 min for one, w7622). Nothing is moved without the dispatcher, and a slot holder is never offered. A waiter the dispatcher leaves where it is gets the offer again every 20 min while it still waits (at most 3 lines an
hour per waiter, w7622). A worker mid-turn cannot be
moved, so `take --wait` says once, after 20 min in line, to push its branch, start the wait again in the background
and end its turn, or end it with a wake_me check-in (its place is kept meanwhile).

**No new slot: `noNewHeavyWork`** (w11267). On a computer whose `machine_settings` `noNewHeavyWork` is on, `ffu-slot take` hands a
worker no new slot and says how to go on without one (exit 3, not 4: there is no line to wait in); the slot it holds stays its
own ([machines.md](machines.md), "A computer's work settings"). While the setting has an end that comes within a day of when it was
set (w11596), the line is kept instead: the take is refused with exit 4 and the time it ends, the worker waits asleep with
`blocked_on` `ffu_slot`, nobody asleep is woken, and slots go out in the same order when it ends.

**Waiting asleep: `blocked_on` with `ffu_slot: true`** (w10898, lothsahn). On 2026-12-24 two m3 workers that found both slots held
opened ffu #3412 and #3413 with code nothing had compiled, so CI was the first compile: a plain error there costs a CI run and
another after the fix, while ffu's CI queue held about 100 pull requests. A worker with ffu code to compile and no slot free
now ends its turn on that wait and pushes when it has built, linted and tested.
- **The wait** is a gate of kind `ffuslot` on the worker's own computer, set only by the worker and waited for alone. It is
  refused to a worker that already holds a slot (it could wait for its own), and where no slots are reported.
- **Its turn** (`slotTurn`, `server/ffuSlotWait.ts`): free slots go to those just resumed for one, then by priority, then by who
  asked first, over sleeping and asking workers alike. Low disk, a computer offline or paused, or a report older than the
  wait never clears it. A day without a slot marks it stuck.
- **Looked at every 15 s** (`BlockerWatch.slotLook`), apart from the look that reads GitHub for the CI waits: on 2026-12-25 that one
  took 195 to 274 s a round, and freed slots on biscuit lay empty for up to 15 min beside sleeping workers.
- **The slot is set aside** for 10 min (`SLOT_GRANT_MS`) from the resume, and counts as taken for a new FFU worker placed there.
- **The daemon keeps the place**: the clean-up facts name who sleeps (`SessionOwner.slotWait`), so its place outlives the 30 min
  and a freed slot is held back from those behind it. With the portal's link down, or its word over 15 min old, it holds nothing
  back. A closed request ends the wait.
- **Mixed versions**: an older daemon ignores the mark, so a resumed worker may find the slot taken and waits again; an older
  portal refuses the call, and the worker uses `take --wait` or wake_me as before.
Test: `server/w10898SlotWait.test.ts`.

**The worker resumed for a slot goes before the ones still asleep** (w10337). On 2026-12-25 m3's two slots stayed empty for an hour
with five workers in line: the portal resumed one, the daemon's line put the workers still asleep before it, and none of those could
take a slot, so the grant ran out after 10 min and the next one met the same refusal. `SessionOwner.slotGranted` now tells the daemon
who was resumed: it goes past everyone in line, once (since w11473 past a more urgent worker too, below). Workers in line are also
kept on file (24 h at most, counting for nothing) while the link is lost or the facts are old, so a daemon restart costs nobody its
place, and `cleanup-facts.json` carries no disk lines until the portal's welcome: m3's `daemon.json` said 50 GB against the portal's
15, and takes were refused for disk after each restart. A released slot that a new worker would be refused says so in `ffu-slot
list` and `list_sandboxes`: `SET ASIDE` for a resumed worker, `NEXT IN LINE` for one that asks or sleeps, or `WAITS FOR DISK` with
the numbers and that clean-up takes the target itself (5 min after its last use, 15 on Windows, looked at every 2 min).
Test: `server/w10337SlotGrant.test.ts`.

**A slot set aside for a resumed worker goes to nobody else** (w11473, lothsahn). On biscuit on 2026-12-25 f023fb5c (high) took slot1
at 16:22Z while the portal was resuming 64a4d218 (normal) for it: strict priority went before a reservation, and the slot list called
the slot "set aside" for a sleeper that a more urgent worker may go before.
- **Whatever its priority**, any other worker's `take` is refused and told whose the slot is and until when. That covers a slot a
  sweep freed from the asker, and a reservation whose worker the line on file has lost. The refused worker waits in line as usual.
- **A take under way** reads the portal's word again before the slot changes hands and once its checkout is set up: when a worker was
  resumed for the slot meanwhile, the take is refused and leaves the slot released.
- **Told at once**: the portal sends the computer the reservation as it makes it (`Machines.tellOwnersSoon`), not at its next
  heartbeat. The computer ends it after `SLOT_GRANT_MS` by its own clock too, so a late word holds no slot.
- **Before a worker is resumed** no slot is set aside: priority decides, and the list says `next in line`.
- **One worker, one slot**: a worker waiting under several requests has one place and one slot set aside (dd82c030 waited under five,
  and counted as five ahead of those behind it).
Test: `server/w11473SlotReserved.test.ts`.

**What the resumed worker is told holds when it reads it** (w11593, lothsahn). On LothDesktop on 2026-12-26 85ba5146 was unblocked at
14:51Z, waited 3 min at the computer's agent limit, was told twice that a slot was set aside for it for 10 minutes, and its two takes
failed: four other workers had held every slot since 14:50 to 14:53Z.
- **Two portals, one computer**: each daemon writes its own portal's set-asides to `ffu-sandboxes/.set-aside`, and every take and
  the slot list read them all. Before, a daemon that could not hear the other one dropped both portals' set-asides. A file counts for
  `SLOT_GRANT_MS` from its time, whatever else is down. The slot report lists them (`setAside`), so a portal gives no worker of its
  own a slot the other one set aside (`slotsSetAsideElsewhere`).
- **A sleeping worker's place is on file too** (w10397): each daemon writes its own portal's sleeping workers to
  `ffu-sandboxes/.asleep`, and every take, list and sweep reads them all. A daemon that does not know a worker (another portal's, or
  one on the move) no longer drops its place. A place waits up to 30 min after its worker last slept (`SLEEPER_KEEP_MS`) to be
  started or known to its new portal, and ends when the worker gets a slot.
- **`take` and `list` answer in bounded time** (w10397): `list` judges the slots for 20 s at most (`LIST_JUDGE_MS`; 35 s in the
  daemon's report), and a slot not judged by then is shown as not free, with the reason. A take's waits for its two locks share one
  limit, `LOCK_WAIT_MS`; each had its own. While a take waits for the daemon's answer it says so after 10 s, then every 2 min.
- **Judged again as the message goes out** (`Orchestrators.resumeNow`): the 10 minutes begin then. If they ran out on the way and a
  slot is still the worker's to take, it gets a new set-aside. If not, the worker is not started: its request is Blocked on a slot
  again with its place in line, and the rest of the message is kept for the next resume.
- **Confirmed first**: the message waits until the computer's report lists the set-aside, for 3 min at most (`SLOT_CONFIRM_MS`). An
  older daemon's report has no such list, and nothing waits for it.
- **A worker that cannot start holds no slot for long**: when its computer refuses the start, the 10 minutes run from the moment its
  gate cleared.
- **Once**: a resume the worker's transcript shows, or that waits already, does not go again, and a daemon does not hand a running
  process a message it handed it in the last 9 min.
Test: `server/w11593SlotSetAside.test.ts`.

A worker that holds a slot builds only in the slot's target (w4258, lothsahn: "A worker that holds an ffu slot builds in
that slot's target and never in a private $TMPDIR/ffu-target"). The guard (`server/ffuTargetGuard.ts`) refuses a command
that points `CARGO_TARGET_DIR` or `--target-dir` into the worker's temp folder while its session holds a slot, and the
clean-up gives such a worker's temp-folder targets a cap of 0, so one goes once cargo is done with it. A baseline of
another commit (a RED run on main) is built in the slot too: check that commit out there, build, and switch back; both
builds stay warm in the one target, and the sweep below keeps both while either is recent.

Two FFU requests may edit the same file at once (w5197, lothsahn: "Let FFU look requests run at once; each merges main
before pushing, and the later PR fixes conflicts"). When yours shares files with other FFU work in flight, your start
prompt says which and with whom, and a request started after yours on your files is announced to you in a message headed
"[ffu files shared with work in flight (w5197)]" (asleep on wake_me or blocked_on, you get it with your next wake, w11698).
Merge `origin/main` into your branch only when it conflicts (`ff-pr push`
checks and does; w7947; it runs `tools/keep_sorted.py --remerge` on the conflicted files first, and commits without pushing
when that settles them all, so you compile and test before the next `ff-pr push`; w11720), and if the other pull request merged first, resolve the conflicts in yours. Never merge main in
just to refresh CI or before merging: a pull request's run already tests the branch merged with main, and main's batch
catches the rest (w7947, lothsahn, 2026-12-03: "merge main only on conflict, no up-to-date rule, the main batch catches
the rest"). The dispatcher's side:
docs/orchestrators.md, "FFU rows on the same files run at once".

Your branch is checked out from `origin/<branch>`, or from a new branch made from `origin/main`. A local branch that
holds commits origin lacks is kept as it is. If another slot already has your branch checked out, you get a detached
checkout at its tip (that slot's own, its unpushed commits included), so a take never puts two slots on one branch; push
it with `git push origin HEAD:<branch>`. Each slot is a clone of its own, so git itself does not stop a `git switch <branch>`
there: two slots on one branch then move it each their own way, and the second push is refused as not a fast-forward
(nothing is lost; pull, then push).

A slot is free when (`machine/ffuSlots.ts` `slotFree`):
- no one holds it, or
- you hold it, or
- its holder no longer runs here (`cleanup-facts.json`, `live`) and its checkout has no uncommitted change and no
  commit missing from origin, or (w5885)
- its holder is on no open request (`owners`, while the daemon is connected to the portal): it finished, or
- its holder stopped, or every request it works on waits (blocked, a question, queued), and the slot went unused for
  `FFU_SLOT_WAIT_GRACE_MS` (30 min), or
- the slot went unused for `FFU_SLOT_IDLE_MS` (2 h), whatever its holder does, or
- while others wait, the shorter limits below (w8597);

and in no case while a running process names the slot and its holder runs or the slot was used within 2 h (w8597).

**The holder is the session, not its process** (w7295). A holder that does not run now but that a request still waits for
(`resumable`) while that request is open and not waiting (Working: stopped on a wake_me check-in, or between its process's
stop and start on an FF Factory update) keeps its slot however long the stop, dirty or clean; the grace and idle limits
above do not apply to it (the shorter limits while others wait do, w8597, below). On biscuit, 2026-11-30, the daemon's sweep freed w7254's session dfb35944 from slot3 during its
90 min check-in; it resumed on the new code, wrote its docs in the released checkout, the hook refused its commit, and its
own `take` saved them onto `rescue/ffu-slot/slot3-dfb35944-20dbcdf2` and reset the tree to origin/main.

If the facts file is older than 15 minutes, every other holder counts as running.

"Unused" is the newest of the slot's last `take`, its checkout's git files (the index, which `git status` refreshes, HEAD
and its reflog) and its target's profile folders (`slotLastUsed`). Why these limits: the 30 min is the harness's own line
between a short wait and a long one (a wake_me check-in under 30 min keeps a sandbox, a longer one frees it). ffu's pull
request CI took 123 min at the median and 190 min at p90 (measured, 92 runs, `gh run list -R Final-Factory/ffu` to
2026-11-26), so a slot held through a whole CI wait sat idle for hours, and a resumed worker takes one back cheaply: a
slot last on its branch is picked first. The 2 h is a guess, long beside the ffu loop's slowest step (a cold workspace
build, 221 to 366 s), so only a worker that moved on to other work loses its slot.

**While others wait, shorter limits, and never under a running build** (w8597, lothsahn: "A holder that isn't building
(stopped, waiting on CI, or idle past a sensible limit) gives up its slot"; "Strict priority: an urgent waiter gets the
next free slot ahead of lower priorities"). On LothDesktop on 2026-12-06 all four slots were held 20 to 50 min while five
workers waited, urgent w8564 among them. Worker 1225a205 (w8531) held slot1 unused for 47 min while it ran window captures
from its temp folder; it kept it under the 2 h limit, as a running holder on a working request, until the orchestrator
asked it to release it by hand at 06:40 UTC. The other three holders built again every 14 to 18 min (measured: their
targets' `deps` folders and `ffu-slot list`). A stopped holder on a check-in kept its slot however long the stop (w7295).
So, while another worker asks for a slot (a `take`, or a waiter that asked within 3 min), and the older rules leave none free
and no new slot can be made (the cap, or under 40 GB free, `FFU_NEW_SLOT_MIN_FREE_GB`), `slotFree` also frees:
- a running holder on a working request whose slot went unused for `FFU_SLOT_CONTENDED_IDLE_MS` (25 min), and
- a stopped holder (including a resumable one on a check-in), or one whose requests all wait, after
  `FFU_SLOT_CONTENDED_WAIT_MS` (10 min).

**A timed run counts as use** (w10898). Running a finished build writes nothing in the slot, so on 2026-12-24 biscuit's slot3
was freed as "unused for 44 min" in the three minutes between two timed pairs its worker ran from that slot's builds. A slot
whose holder has an exclusive bench ticket, running or in line, is in use like one a process names. And the daemon's slot
report (every 2 min) notes in `ffu-sandboxes/runs.json` when it last saw a held slot in use, so these limits count from the
end of the last run, not from the last build. A gone holder's slot is not noted: a process it left would keep it for good.

A take with room makes a new slot instead (review of w8597: a take freed an idle holder's slot with room for a new one).
The second review of w8597 added four rules:
- **No more than the line needs:** a sweep frees on these limits only as many slots as the workers asking can take.
  The lowest priority holder's slot goes first, then a stopped or waiting holder's before a running one's, then the one unused
  longest (`contendedOrder`, used by `limitContended` and a take's pick).
- **One waiting in line keeps its own:** a holder that is itself in line for another slot keeps the one it has.
- **The portal must know the holder:** with no word from the portal on holders (disconnected: state unknown), these limits
  free nothing.
- **A freed holder that goes on working:** a running holder freed so is not told. If it writes in the slot afterwards, or a
  process names the slot, no other take resets it until it goes unused for 25 min again. Its own next take gets it back. One
  that did not write gets it back only when no waiter of at least its priority asks. Its message says where a rescue put its
  work and that the checkout was detached. Until then its edits, cargo and git writes in a checkout handed on are refused;
  other shell writes there (`sed -i`, a script) are not, and land in the next holder's tree (eighth review). Each shell call
  starts outside the slot, so such a write must name the slot's path, and `ffu-slot where` no longer gives it.

The third review added two more:
- **Only for a worker with no slot:** the shorter limits free a slot only for a waiter that holds none. A worker that already
  holds a slot and asks for a second branch has its own clean slot switched, never another worker's slot taken for it.
- **A partial view and a freed slot:** a take that sees only part of the processes (a Low worker's own take) resets a slot the
  daemon freed on these limits only within `FREED_FRESH_MS` (3 min) of that free. After that it cannot tell whether the old
  holder started a process there, so it keeps the slot for the old holder while it runs and used the slot within 2 h.

The fourth review added:
- **The daemon checks a freed slot again:** while a slot freed on these limits stays unclaimed, each daemon report marks it
  `recheck` and the auto sweep (on) stamps `freedChecked` when it still finds it unused with the whole view. The 3 min window
  runs from the latest check, so a waiter back from a 15 min check-in still gets the slot instead of stranding it.
- **An edit counts as use:** the files `git status` lists in a freed checkout count as writes by their modification time
  (`editedAt`); the free left the checkout clean, since its work was rescued first.
- **An unreadable process list keeps a freed slot** for its old holder while it runs, as it keeps a held one.
- **Priority decides who gives up a slot:** the lowest priority holder's slot goes first, and these limits never free a
  holder of a higher priority than every worker asking (`top`).
- **A second look:** a sweep or take reads the process list once more just before a contended free's rescue and reset.
  Still open: a cargo started in the checkout shows on no command line until its first rustc or build script.
- **Not changed:** a finished holder's slot is kept while a process names it and its holder runs, with no time limit; a
  leftover `slotN/bin` server keeps it until it ends. Processes whose command line Windows does not give (elevated, another
  user) are not in the list.

The fifth review added:
- **Each slot freed goes to a worker of at least its holder's priority:** for each priority, no more slots of holders at or
  above it are freed than workers at or above it ask (`askers`, `limitContended`). An urgent and a low waiter free one normal
  holder's slot, not two.
- **A slot freed for a worker with none is not another's second:** while a worker with no slot asks, a holder asking for a
  second branch does not take a slot freed on these limits, and does not stand ahead of it in line for one.
- **Edits keep a held slot too:** a held slot past the shorter limit by git and target times is kept while a file `git status`
  lists was changed within the limit. The old holder's take-back counts edits as writes too.
- **The guards refuse a freed holder's writes in the checkout handed to another** (`slotWriteRefusal`): a cargo whose folder,
  `cd` or `--manifest-path` names a slot checkout another session holds or none holds (`checkFfuBuildOutsideSlot`, sixth
  review), and an Edit, Write or NotebookEdit there (`server/guard.ts`, sixth review), as the slot's git hooks refuse its
  commits. A freed holder is told on its next take.
- **Lothsahn's w8597 ask overrides w7295 under contention:** a holder stopped on a check-in keeps its slot however long only
  while nobody waits; with a waiter it gives it up after 10 min, its work rescued first.
- **A stray process keeps a freed slot no longer than 2 h**, as it keeps a held one.
- Still open: a waiter on a check-in longer than 3 min loses its place in line, and `freedChecked` is stamped only with the
  auto sweep on. A rescue whose push fails still frees the slot: the work stays on the rescue branch in the shared clone and
  a later sweep pushes it again (w6803), as for the older rules.

The seventh review added:
- **A take that sees every process pairs freed slots with askers too:** a take run by the daemon under the lease, or any take
  on macOS, applies the same pairing as the sweep (`limitContended`), and never takes a slot of a holder above its own
  priority on these limits.
- **A stalled request counts for priority,** as it counts as open for the holder's state.
- **The leftovers sweep keeps a freed slot as its old holder's** until someone takes it, so its trim does not change the
  target times the slot rules read as use, and the warm target waits for the next taker.
- **The cargo guard judges where the command goes:** the folders after `cd`, `pushd`, `-C` and `--manifest-path`, and the
  shell's folder only when the command does not move. A path the command only mentions (an `ls` of another slot) is not
  judged, and `cd <own slot>/ffu && cargo` from a freed slot passes.
- **The eighth review narrowed the cargo guard:** `eval "$(ffu-slot take|where ...)"` counts as a move into the session's
  own slot, `-C` counts only as cargo's own, and an absolute path counts only under this install's root.
- **The edit guard follows the slot fence:** it refuses only with `ffuSlotFence` on, as the cargo guard does, so "warn" stays
  the escape.
- Still open, documented: between the second look at the process list and the rescue's reset there is a window of a few
  seconds (the rescue's commit and push) in which a cargo started in the checkout is not seen: the slot is reset and handed on
  under it. Its target stays warm, and the guards refuse that holder's next cargo there.

No rule frees a slot that a running process names (`slotInUse`) while its holder runs or within 2 h of its last use, not
these and not the older ones. That covers a cargo,
rustc or linker writing into its target, a test binary from it, or a process whose command line names its checkout.
- **Where the list comes from:** `Win32_Process` on Windows (`listCommandLinesSync`); on LothDesktop one read took 1.5 to
  3.1 s for about 300 processes. On macOS and Linux it is `ps -axww`.
- **Only from a whole view:** the shorter limits free a slot only when this process sees every process (`partialView`,
  `machine/procView.ts`, moved from w8544's take sweep). Below Medium integrity on Windows, `Win32_Process` lists no Medium
  process, so a Low worker's own take applies only the older rules.
- **The daemon frees it, and whole-view takes:** the daemon's slot report and sweep run at Medium, and so does a take the
  daemon runs under the lease; on macOS every take sees every process (seventh review). The report marks such a slot `contended`, and
  the auto sweep (`staleSlotsOf`, `ffuSlotSweep` on) frees it even from a running holder. The waiter's next look (every
  30 s) then takes it, so the slot moves within about one report (2 min) of passing its limit.
- **When the list cannot be read:** the shorter limits free nothing, and the older rules apply as before.
- **Not checked:** a process's working folder, only its command line. A cargo started in the checkout with no path on its
  command line is seen through its rustc children (`--out-dir`) and its test binaries, not during its first fingerprint
  checks.
- **A ceiling for strays:** a process keeps a slot on the older rules only while its holder runs or the slot was used within
  `FFU_SLOT_IDLE_MS` (2 h). A leftover process naming a gone holder's slot, with nothing written there for longer, keeps it
  no more. A real build writes in its target all the time.
- **Waiting on a check-in:** a waiter that stops asking (a wake_me instead of `take --wait`) loses its place after 3 min,
  as before, so strict priority holds only for waiters that keep asking.
- **Process-list timeout:** 20 s, well inside the report's 60 s.

A freed holder's work is saved on a rescue branch first, and its target stays warm. A stopped holder freed so resumes with
its checkout under someone else: its next `take` tells it where its work went (`rescue/ffu-slot/...`). "Unused" now also
counts the target's `build` and `incremental` folders.

The line orders waiters by priority first, then by when each first asked. A worker not yet in line goes in by its priority,
so an urgent worker's first take gets a free slot ahead of normal ones already waiting, unless it is set aside for a worker
resumed for it (w11473). The priority is the highest priority
of the open requests the waiter works on, as the portal sends it in `owners` (`server/resumable.ts`, `sessionPriority`). An
older portal sends none, and that counts as normal.

**Who frees a stale slot (w6484).** Until w6484 only the next `take` or a hand-run `ffu-slot sweep` freed one: the rule
above judged a slot free, but nothing acted on it while no worker needed a slot. So stale holds stayed "held" on the page
for hours (BEAST slot3 for 5 h on 2026-11-26, w6179; BEAST slot3 and slot4 and m5 slot1 on 2026-11-27, 4 to 16 h), and a
person filed a request each time to free them by hand. Now the daemon acts on its own slot report (`ffu-slot list --json`,
every 2 min, `FFU_REPORT_MS`): when it names a stale slot, the stale-output setting `ffuSlotSweep`
(`machines.cleanup.staleOutput.ffuSlotSweep`) says what happens (`machine/ffuSlotAutoSweep.ts`):

- `on` is the default since the enforce step (w6484, after the warn-only #1500; lothsahn: "Turn it on everywhere: free
  stale slots by themselves."). The portal's `machines.cleanup.staleOutput.ffuSlotSweep` set to `warn` or `off` takes it
  back on every machine at its next settings push, with nobody at the machine.
- `warn`: daemon.log says `ffu slots: auto sweep (warn-only, ffuSlotSweep warn): would free
  <slot> on <branch>: <why>`, once per slot and holder; nothing is freed. A released slot above the computer's set count goes
  all the same (w11648).
- `on`: the daemon runs `ffu-slot sweep` as its own process (`runFfuSlotSweep`, no session), the same rule, lock and rescue
  as a worker's sweep, and logs each line it printed as `ffu slots: auto sweep: ...`. A failure is one log line
  (`auto sweep failed: ...`) and never stops the daemon. It is not killed on a timer: killed inside the lock it would leave
  the lock held for 15 min and its git running in the checkout; its lock wait (10 min) and each git call (20 min) end it.

Both modes act only on a holder that no longer runs (`holderIs` stopped or gone; a sessionless sweep skips running
holders). A running holder's stale slot (on no open request, or idle past 2 h) is left to the next `take`, which frees it
and hands it over in one locked step: freed with no take behind it, the holder would go on writing in a released slot, and
the next take's reset would drop that work with nothing to rescue (w6495's review of #1500, reproduced by a test).
- `off`: nothing.

A slot a sweep freed remembers its holder (`freedFrom` in slots.json). If that holder resumes (after waiting on CI, say)
and writes in its old checkout, the slot's verdict becomes "released; ... saved on a rescue branch first", and the next take
saves that work under the holder's name (and tells it) before it resets the checkout (w6510's review of #1500). If the holder
itself takes again first (its branch, or no branch), it gets the slot back as it left it, changes in place, with no reset
and no rescue (w7295).

The portal sets it, so turning it back off needs nobody at the machine. `ffu-slot sweep` no longer needs FF_SESSION_ID
(the daemon's sweep has none; it holds no slot, so every holder is another's).

**Its holder's work is saved first, never dropped** (`rescueWork`). Before a taken slot's checkout is reset, its
uncommitted changes are committed and its tip is kept as branch `rescue/ffu-slot/<slot>-<holder>-<sha8>` in the shared
clone (a local branch, which `fetch --prune` never drops), then pushed to origin (ffu's CI runs on pushes to `main` and
tags only, so the push starts nothing). If the commit fails, the take fails and the checkout stays as it was. A take
never resets or cleans a checkout that still holds uncommitted or untracked changes (w7295): changes in a slot someone
released (and wrote in after) are saved the same way, as `rescue/ffu-slot/<slot>-released-<sha8>`, and `prepare` itself
refuses the reset while `git status` shows any change or cannot be read.

**What a take looks for before the reset** (w11639, `saveBeforeReset`; tests: `server/w11639FfuTakeSavesWork.test.ts`, `server/w11639FfuTakeRefuses.test.ts`):

| Left in the slot | What the take does |
| --- | --- |
| modified, staged or untracked files | committed to a rescue branch |
| edits marked `assume-unchanged` or `skip-worktree`, which `git status` passes over | the marks are cleared, then as above |
| commits origin lacks, on a branch or a detached HEAD | a rescue branch; when the take is for that very branch, they stay on it |
| stashes | `rescue/ffu-slot/<slot>-stash-<sha8>` when the slot changes hands, and they stay in the slot |
| files but no `.git` | the folder is moved to `<slot>/ffu.kept-<ms>`; a slot with one is never retired |
| files git ignores (build output) | not saved |
| a look, a save or the read-back that fails or times out | the take is refused and the files stay |

Each rescue is read back from the shared clone before anything moves. A push to origin that fails refuses nothing: the rescue
stays in the shared clone and is pushed again later. Every take prints one line, and logs it in
`ffu-sandboxes/take-sweep.log`: `checkout before the take (w11639): slot3, last <worker>'s on <branch>: clean, nothing to save`,
or what was there and where it is saved. Your own slot taken again is not reset.

The rescue's git and the take's reset, clean and checkout run pinned to the slot's own folders (w7089,
`server/checkoutPin.ts`, shared with saveWork): `GIT_WORK_TREE` always, and `GIT_DIR`/`GIT_COMMON_DIR` when the slot's `.git`
is a worktree entry of `ffu-sandboxes/repo` naming it back. Before w7089 a holder that set `core.worktree` (or pointed its
`.git` file at a git folder of its own) had the rescue commit, and the next take's `clean -fdq` act on, a folder of the
holder's choosing (measured on BEAST, `server/checkoutPin.test.ts`). A layout the pin does not know, or a link inside the git
folder where git writes (a junction at `logs/refs/heads`), is said in warn (`ffu-slot: <slot>: w7089 warn: ...`), and the
rescue goes on as before with the work tree pinned.

Under enforce (w7100, the portal's `checkoutPin` setting per machine) such a slot is refused instead, before git runs. ffu-slot
reads the mode from `<worker root>/checkout-pin.json`, which the daemon rewrites at start and whenever the setting arrives, so a
flip reaches agents already running; `FF_CHECKOUT_PIN` in the agent's environment only counts when that file is missing. A take
skips a free slot the pin refuses (`ffu-slot: skipped <slot>: refused (w7100 checkoutPin enforce): ...`) and takes or makes
another, so one bad slot does not stop every take; with no other slot, the take fails as "all held". A rescue itself refuses the
same way, and the daemon's sweep says `kept <slot> held by <holder>` and goes on to the next slot. Either way the slot keeps its holder and its uncommitted work; nothing resets or cleans it. A rescue that
fails for any other reason is also kept held by the sweep now (before w7100 it threw out of the sweep). LothDesktop enforces by
default, every other machine warns; `set_app_config checkoutPin { machines: { <id>: "warn" } }` puts a machine back with no
one at it (its daemon gets it with its clean-up config at once).

The rescue commit is made as a GitHub noreply address (w6803, `rescueIdentity`): the run's own command-scope identity
when it is one (a worker's take carries FF Factory's public identity), else `FF Factory ffu-slot rescue
<ffu-slot-rescue@users.noreply.github.com>`, passed as `-c user.name/user.email` on that commit only, never by changing a
machine's gitconfig. Before w6803 the daemon's sweep committed as the machine's own identity, and on m5 that is a private
address: GitHub refused the push with GH007 (2026-11-28 03:08Z) and the work stayed in the shared clone only. A failed
push leaves the branch in the shared clone, prints `ffu-slot: rescue push failed: ...` (the daemon logs it as `ffu slots:
auto sweep failed: rescue push of ...`), and is tried again by every sweep `RESCUE_RETRY_MS` (30 min) apart until it is on
origin: the slot report's `unpushedRescues` makes the daemon run a sweep for it even when no slot is stale. A push GitHub
refuses for an email (GH007) on a rescue commit of FF Factory's own (subject `ffu-slot rescue:`) makes that one commit again
as the noreply identity, same tree and parent, on `<branch>-noreply`, and pushes that; the original branch stays local and
anyone's own commits are never rewritten. An unpushed rescue stays listed past the fortnight.

**A push GitHub refuses for good is settled once (w11177, `machine/rescueRefusal.ts`).** On BEAST two rescues held a 324 MB
`bin/ffu-w8772.exe`; GitHub takes no file over 100 MB, and every sweep pushed them again. Now a rescue refused for a file's size
is made again without the files over the limit, in its whole unpushed history, on `<branch>-trimmed`, and that is pushed. The
original branch stays in the shared clone, so the left-out file is still there: `git -C <worker root>/ffu-sandboxes/repo show
<branch>:<path> > <file>`. `slots.json` and `ffu-slot list` record each left-out file by path, size and git hash (`git hash-object <file>`). One that is not
known to be build output (`isBuildOutput`: in a cargo `target/` folder, or an `ffu*` program or its symbols) is named as such and its
rescue stays listed past the fortnight. Any other refusal for good (a `GH0xx` rule, a pack over the limit, a history of more than
50 commits, one that three tries could not make again in 8 minutes each, an oversized file whose name is not UTF-8) keeps the branch local and is not pushed again. Either way the daemon's log says it once. A push that failed
because the network or GitHub was down is tried again as before. The portal's `machines.cleanup.staleOutput.rescueRefusals`
set to `off` puts back the old behaviour (every pass pushes it whole again); the daemon hands it to `ffu-slot` in
`<worker root>/ffu-rescue-refusals.json`.
 `slots.json` lists each
rescue for a fortnight (`ffu-slot list`), and the
holder is told once, on its next `take`: `your slot slot1 went to another worker ...; your work there is on branch ...`.
A worker that may lose its slot runs `eval "$(ffu-slot take --branch <b>)"` again at the start of each command rather
than `cd` into a slot path it remembers: `take` keeps the slot it holds, or gives it another.

The `ffu-slot` shim (`machine/ffuSlots.ts`) is written by the machine daemon into the same folder as `ff-leftovers` and
`ff-pr`, which is first on every worker's PATH. Its default is 4 slots per machine (`FFU_SLOTS_DEFAULT_MAX`, a guess),
so 4 × the 16 GB cap is 64 GB at most.

**How many slots a computer has is a live setting** (w10899; lothsahn, 2026-12-24: "everything needs to be standard across
all machines. If machines differ, it should be a setting you can change"). Every computer has 4, and a coordinator changes
one with `machine_settings`: `{machine, setting: "ffuBuildSlots", value: 1 to 4 or "default", why}`. It needs no restart and
nobody cleans up. No build work at all on a computer is its `noBuildWork` setting, not a count of 0.

- **Where it is kept.** On the machine record (`Machine.ffuSlotCount`: count, who, why, when), so it outlives portal
  restarts, a daemon's updates and a reinstall. The portal sends it to the daemon when it changes and at every connect
  (`ffu_slot_count`), so a computer that was offline gets it as it links. The daemon keeps it in
  `<worker root>/ffu-slot-count.json`, which every `ffu-slot` run reads: a running agent's next take, and a `take --wait` in
  progress, use the new count. No file: `FF_FFU_SLOTS_MAX`, else 4.
- **Lowered.** Slots with a number above the count are handed to nobody. A held one stays its holder's until it is released,
  and uses up one of the count meanwhile. A released one is removed by the daemon's sweep (`ffuSlotSweep`; on `warn`
  only one with nothing left to save, by `ffu-slot sweep --over-count`, w11648: a count under the default is a person's own choice; one that cannot go is tried again after 30 minutes), once nothing runs in it: uncommitted changes, and every commit of its branches and stashes that is on no
  branch of origin, first go to `rescue/ffu-slot/...` branches in the shared clone, pushed when they can be. Files git
  ignores are not saved, but a git repository somebody made anywhere in the slot, outside its checkout's own and cargo's, keeps the
  slot until it is gone (w10337): the clean-up, which asks git about unsaved work, takes cargo output with one in it, and one
  elsewhere is somebody's to remove. Its folder then moves to `ffu-sandboxes/retired/` in one rename and the daemon deletes it in the
  background. What cannot be saved, moved or deleted stays, is logged with its reason, and is tried again.
- **Raised.** The next takes that find no free slot make the missing ones again, with a cold target.
- **What reads it.** The portal reads every slot report under the count (`limitFfuReport`), so placement, the disk reserved
  for builds, `list_machines` and the overview use one value, also for a daemon too old to know the setting.
- **Read back.** `machine_settings` with only the machine, and `list_machines`, show the count set (by whom, when, why) and the
  count the computer really uses, and say `DIFFERS` with the reason when they are not the same. `ffu-slot list` ends its slots
  with a `count` line. Tests: `server/w10899FfuSlotCount.test.ts`.

**A cargo build of ffu outside a slot is refused** (w5920, the enforce step after w5885's warn stage; `server/ffuSlotBuildGuard.ts`
in the PreToolUse guard). A worker that holds no slot and runs `cargo build`, `test`, `check`, `clippy`, `run`, `bench`,
`nextest`, `doc`, `rustc`, `fix` or `install --path` on ffu outside `ffu-sandboxes` is refused, and told to run `ffu-slot take --wait 9 --branch <b>` or call `blocked_on`
with `ffu_slot: true`, whatever its target: the w4258 guard's old fallback, "a worker with no slot still builds in its
temp folder", is gone. That guard no longer judges a worker with no slot at all, so a temp target for another Rust project
(`CARGO_TARGET_DIR="$TMPDIR/ffu-target" cargo build` in a probe crate) passes: whether a build is ffu is decided once, from
the crate's Cargo.toml, not from letters in a path (review w7889). `cargo -C <dir> build` (or `-C<dir>`) is read in that folder.

What counts as such a build: `cargo` in a command's place (after `;`, `&&`, `|`, `if`, `while`, `!`, env assignments, and
runners with their flags: `time` and `/usr/bin/time -l`, `env -u X`, `nice -n 10`, `timeout -s KILL 600`, `caffeinate -i`,
`sudo`, `rustup run <toolchain>`), never as data (a grep or rg pattern, an echo, a commit message, a PR body, the body of a
heredoc fed to anything but a shell: python writing a README, cat writing a PR body), with one of those subcommands, in a
folder followed through `cd`, `pushd`, `Push-Location`, `cargo -C`, `--manifest-path`, `install --path`, `~` and variables
set earlier in the same command, whose Cargo.toml is ffu's: a workspace whose members or dependencies are named `ffu-*`, or a
crate inside one or depending on one. A crate's own name does not count (review w7891): a lone `cargo new ffu-probe`, with no
ffu workspace above it and no ffu dependency, passes, as does any crate that is not ffu whatever its folder is called. A
folder with no Cargo.toml yet is ffu only when the same command cloned ffu into it (`git clone .../Final-Factory/ffu.git
$TMPDIR/eng2 && cd $TMPDIR/eng2 && cargo build`, or `gh repo clone`; the URL or the folder says ffu as a word: `ffu`, `ffu2`,
never `diffusion`). When the folder cannot be known from the text (a shell variable set in an earlier command), only a cargo
that names an ffu crate (`-p ffu-sim`, `--bin ffu`) or an ffu `--manifest-path` counts: a folder name alone proved nothing
(the w5920 census found a probe crate in fake `slotN/ffu` folders). A cargo build of another Rust project passes, and so does
`cargo install <name>` from the registry.

Setting the slot up in the same command (w7899, review w7891's P2): `eval "$(ffu-slot take --branch <b>)" && cargo test`
passes, as a build in or into a slot does. When no slot is free, `take` (or `where` with none held) prints `false` on
stdout as well as its message on stderr, so `eval` fails and the `&&` chain stops: before, `eval ""` was true and the build
ran in the temp clone. After `;`, `||` or a new line the next command runs wherever the shell was, so it is judged there,
and a `cd` after the setup to a folder outside the slots is judged as any other. Chain a build to its take with `&&`.
An agent outside the worker fences (`take` exits 5) gets no `false`: it builds in its own temp folder.

A brief that orders a measured build outside a slot (an A/B's cold target, as the sccache legs w7864, w7872 and w7880 did)
says so, and the leg puts `FF_FFU_SLOT_FENCE=off` before its cargo (`FF_FFU_SLOT_FENCE=off CARGO_TARGET_DIR=... cargo build
...`, or `export FF_FFU_SLOT_FENCE=off` earlier in the same command): the guard and the note pass that command. The
guard reads only the command's own text, so an export in an earlier Bash call does not carry over (review w7891). It counts
only in a command's place, not inside an echo, and the portal logs every cargo build that uses it ("ffu slot fence: <session>
ran a cargo build with FF_FFU_SLOT_FENCE=off"), so a use no brief ordered shows up. It is for an ordered measurement only,
never a way round a busy slot. A temp-folder `CARGO_TARGET_DIR` set by a command that runs no cargo build is not refused.

The w5920 census (the warn note's week, 2026-11-26 to 12-03, about 120 worker commands sampled from the transcripts, since
they do not keep hook notes) found 6 false notes, all fixed above: five where cargo was text in a heredoc (two README edits
by python, three PR bodies, one a command that also ran `ffu-slot release`, so the after-the-run note saw no slot held;
the guard judges before the command runs, and the note now skips a command that releases its slot), and one probe crate in
folders named `slotN/ffu`. Its true hits were 4 ordered measurement legs, which the opt-out covers.

Left alone (the escapes): a machine with no `ffu-sandboxes` folder, or no `ffu-slot` command on the worker's PATH; an agent
outside the worker fences (`FF_MEDIUM_AGENT_CACHES` "on", whose `take` exits 5 and which builds in its own temp folder). A
guard that throws refuses the command since w11665 ([worker-fence.md](worker-fence.md#an-error-in-the-guard-itself-w11665)).

**The recovery switch, which needs nobody at the machine:** config `ffuSlotFence`, an owner's key (`set_app_config` or the
portal's settings). `"on"` (unset) refuses; `"warn"` stops refusing, and only w5885's after-the-run note stays
(`server/ffuSlotBuildHook.ts`, at most once per 30 min, now with the guard's matcher so the two agree). The portal sends the
mode in each worker's launch spec, so a change reaches a worker at its next turn; a daemon older than w5920 ignores it and
only warns.

**A git write in a slot you do not hold is refused** (w6038). In w5681 a worker resumed after a long wait, cd'd into a slot
path from a saved `$TMPDIR` script, and made a merge commit on another worker's branch; five skill lessons had not stopped
it. `take` now points the shared clone's `core.hooksPath` at `machine/ffuSlotHooks/` (FF Factory's own code, which no worker
writes) and writes `slot<N>/holder` (`holder <session>`, `branch <branch>`) beside each checkout whenever it writes
`slots.json`. The hooks (`reference-transaction`, `pre-push`, `pre-rebase`, sharing `slot-guard.sh`) refuse, naming the
slot, its holder and the holder's branch:

- any ref write (commit, merge, cherry-pick, rebase, reset, stash, branch, tag; `--no-verify` does not skip
  `reference-transaction`) and any push, when `FF_SESSION_ID` is not the slot's holder, or the slot is released;
- the same when the holder's checkout is on a branch other than the one `take` recorded (detached is let through: a rebase,
  or the "checked out in another slot" case).

Let through: no `FF_SESSION_ID` (a person's shell, the daemon), a slot with no holder file yet, a fetch (remote-tracking refs),
a checkout's HEAD switch (a symref), and a ref set to the commit it is on (`merge --abort`). FF Factory's own git
(`gitSpawnSync`: `take`, the rescue, the portal's report) runs with `core.hooksPath` on `server/gitHooks` and never meets
these hooks; `ff-pr push` and `merge` run the same check in TypeScript (`slotWriteRefusal`) before any git, since their git
is fenced too. The hooks use shell builtins only (no git call): measured on M5, a commit costs 15 to 20 ms more (14.6 ms
without, 29 to 35 ms with, 40 empty commits each). Not covered: `git reset --hard` and `git checkout -- <path>` rewrite files
before their ref update (git has no hook before them), so the ref stays but the files moved; a merge the hook stops leaves its
files merged (`git merge --abort` puts them back). Recovery if the check ever misfires: `ffu-slot take` rewrites the holder
file, and a shell with `FF_SESSION_ID` unset skips the check.

**So a worker's git write in a slot it does not hold is refused before git runs** (w9993). On beast on 2026-12-19 a former
holder (w9860's worker) ran `cd F:/ffw/ffu-sandboxes/slot2/ffu && git checkout -q --detach origin/main` in the slot w9302's
worker held: the `reference-transaction` hook refused the HEAD move, but the files and the index were already origin/main's
(the holder's 8 committed files reverted and staged, 225 files changed, mid ci_local). The PreToolUse guard
(`server/ffuSlotGitGuard.ts`, beside the cargo fence) now refuses any git command that is not read-only (checkout, switch,
reset, restore, stash, clean, add, commit, merge, pull, rebase, `checkout -- <path>`, an alias, ...) when it runs in a slot
checkout whose holder file names another session or none. It follows where git runs as the cargo fence does: the shell's cwd,
`cd`/`pushd`/`Set-Location`, `git -C`, `--git-dir`/`--work-tree` and `GIT_DIR`/`GIT_WORK_TREE`, in Windows, forward-slash and
Git Bash (`/f/ffw/...`) spellings, only under this machine's install folder. Let through: read-only git (status, log, diff,
show, fetch, rev-parse, `branch`/`tag`/`stash`/`remote`/`config` in their listing forms), the holder (on any branch, so
`git switch <its branch>` still takes it back), git after `eval "$(ffu-slot take ...)" &&`, and a folder the text cannot follow.
A script's own git (`bash x.sh`) is not seen; the hooks above stay for it. Config `ffuSlotFence` "warn" turns this off with
the cargo fence. Tested with a real fixture slot (`server/ffuSlotGitGuard.test.ts`): a non-holder's checkout, switch,
`reset --hard`, restore, stash and `checkout -- <path>` leave HEAD, the index and the files as they were; the holder's run.

**On Windows the slots run a native `reference-transaction`** (w6062). Git runs that hook at every phase of every ref
transaction: 7 times for one `git commit` (preparing, prepared, committed; preparing, aborted, prepared, committed), and each
start of Git Bash's `sh` cost about 30 ms on LothDesktop, so the shell hooks added about 210 ms per commit (measured; the
hook already exited at once outside `prepared`, and an `exit 0` shell hook cost the same). `machine/ffuSlotHooks/native/
reference_transaction.rs` is the same check in Rust (std only). `take` on Windows builds it once per version of the hooks
with `rustc` (on PATH, else `CARGO_HOME`, `<root>/tools/cargo` with its `rustup` beside it, `<root>/cache/cargo`,
`~/.cargo`; about 4 s) into `ffu-sandboxes/hooks/<hash>/` beside copies of `pre-push`, `pre-rebase` and `slot-guard.sh`,
and points `core.hooksPath` there; no rustc, or a failed build, keeps the shell hooks (`take` says so). That folder is a
worker's to write, as the shared clone's config already is: the guard stops slips, not a worker set on getting past it.
The daemon does not build it: its rustc would be one a Low worker can write. macOS and Linux keep the shell hooks (about
2 ms a call). Change `slot-guard.sh` and the `.rs` together: `server/ffuSlotGuard.test.ts` runs every refusal on both.
Cost on LothDesktop (measured 2026-11-26, 40 empty commits per hook set, interleaved, under an exclusive bench ticket; the median a commit adds over no hooks, in the two calmest of three runs): the shell hooks added 237 and 296 ms, the native hook 90 and 102 ms. Most of what is left is Windows starting the hook 7 times.

## On the portal (w5912)

Each machine's ffu slots show on its page, in a set of their own under its sandboxes (`web/src/components/FfuSlots.tsx`),
and in `list_sandboxes` and `list_machines` (`server/ffuSlotsView.ts`): for each slot, the holder (its title and request
when the portal knows the session), whether it runs, stopped or is gone, its branch and commit, since when it is held and
when it was last used, its target's size, and whether the hold is **stale**. Stale is `ffu-slot list`'s own judgement: a
held slot `slotFree` calls free (its holder is gone with its work pushed, or stopped or waiting past `FFU_SLOT_WAIT_GRACE_MS`, or idle
past `FFU_SLOT_IDLE_MS`, w5885); the next `take`, or the daemon's auto sweep with `ffuSlotSweep` on (w6484), frees it, so the page has no action.

- The daemon runs `ffu-slot list --json` (`slotsReport`) in a child process every 2 minutes, and within about 30 seconds of a slot being given back (`slotGivenBack`, w11648), so the next worker in line is woken without waiting for the 2 minutes (`FFU_REPORT_MS`,
  `readFfuSlotsReport`), so the `git rev-parse` and `git status` in each checkout never block it, and sends the result in its
  15-second stats (`MachineStats.ffuSlots`). A machine with no `slots.json` sends none.
- A target's size is the one the clean-up pass last measured (the `ffuSized` hook of `planInstallLeftovers`, hourly or on
  a stale pass), never a `du` of its own; a slot not measured yet shows none.
- The page state gets each slot without its `why` sentence (`pageStats`), which the tools keep.

## A computer that always builds

`steadyFfu` (w11648) keeps one FFU build and its agent going on a computer with little disk and few agent places. It is off
on every computer until a person sets it: `add_machine` with `steady_ffu: true`, on the record of **each portal** that has the
computer. It was made for m3 (18 GB RAM, usually 15 to 40 GB free, one build slot). It changes this there, and nothing elsewhere:

- **The disk line.** A worker refused for disk that went to sleep holds the room from nobody. Without it, it does for 3 minutes
  after its last ask. It keeps its place in line, and the portal resumes it once the disk has room (`server/ffuSlotWait.ts`
  `slotTurn`); the slot is then set aside for it for 10 minutes, or until it asks. After that the next in line may take it.
- **The slot line.** A worker asleep in line keeps a released slot from a worker that asks for 10 minutes after the release
  (`SLEEPER_HOLD_MS`), time for its portal to resume it. Time under memory pressure, without a link to the portal, or while a slot is set aside for another
  resumed worker does not count (`sleepersSince` in the facts, `SleeperClock`), and with more slots every released one must have stood that
  long. After that a worker that holds no slot and asks takes it, and the sleeper keeps its place for the next one. A slot set aside for a resumed worker is still its alone. Without the setting a sleeper holds it for as long as it sleeps.
- **What a warm slot is charged.** What builds in warm targets on this computer measured (`measuredBuildGB`), also when that
  is under the fixed 10 GB (`FFU_HANDOVER_GB`), and never less than what its target lacks of a cold build's 14 GB.
- **Where new FFU work may start.** With free disk of the warning line (`disk_warn_gb`) plus that charge, in place of 30 GB
  (`shared/capacity.ts` `steadyFloorGB`), and never more than 30 GB asks. With a line of 10 GB and builds measured at 11 GB that is
  21 GB beside another build, on top of what that one may still write, 20 GB with none writing (the take then asks its fixed figures at most), and 24 GB for a cold slot.
  With every slot held and no more to be made, the smallest held slot counts, since a new worker gets one of those; one of unknown size counts as cold.
  The size comes from the clean-up passes, or from the take and the release (`sized` in `slots.json`), whichever is newer: a project's own daemon runs no pass.
- **Its empty slot comes first.** FFU work that needs only an agent goes to a computer whose build slots all stand empty, with the disk for a
  build and the pressure normal, before it goes anywhere else: before `placement.prefer`, the spread by room, and although
  `placement.avoid` keeps other work off it (`server/placement.ts` `emptySlotFirst`). Never past a hold, the agent limit, a
  computer the request is pinned to or cannot run on (a game player on a Mac that starts none), or a worker that goes on where it was.
- **Also for work queued or started elsewhere.** The computers a queue entry names (`queuedFor.needs`) are those the dispatcher said
  can take the work, not the only ones: while the slot stands empty, auto-dispatch, the capacity ping and `decide_work queue` offer
  such FFU work to it too (`server/exclusionAudit.ts` `needsLetEmptySlot`). Not for work queued with `needs_only`, a pin, a worker,
  a move to another computer, a leg, timing, GPU or load work, or whose words (a group: any member's) name one of those computers,
  rule this one out or say it needs another system ("needs Windows", for a Mac). A dispatcher's own start elsewhere is refused once a request when the empty
  slot can take it; the same call again goes through. A start that passes the slot over logs why ("whose ffu slot stands empty").
- **A free slot's size.** The daemon's look measures a free slot whose target changed since its size was read, once a change, so a
  warm slot released under memory pressure is not asked for a cold build's free disk (`machine/ffuSlots.ts` `sizeFree`).
- **CPU.** The computer's first FFU build does not wait for a CPU that other agents fill (`server/placement.ts` `forFirstFfu`).
  Other work, and a second FFU build, wait as before, and so does a portal that counts another project's agents there.
- **The agent place.** The main daemon keeps each project's reserve free at all times, not only for 5 minutes after it refused
  a start (docs/multi-project.md §5). One place therefore stays empty while the project has nothing to do there. It counts against
  the computer's agent limit and not as load. The computer's last place is never kept, a restart of the project's daemon loses it
  only after 5 minutes (`CHILDREN.KEEP_PLACES_MS`), and a project that leaves the computer keeps none.
- **The slot holder's place.** The reserve is met by any one worker of the project, so it did not help the worker that holds the
  build slot: on m3 (2026-12-27 23:01Z) one was refused 30 starts in 14 minutes, "already 3 agents mid-turn", and lost the slot. Between two turns of
  a slot's holder, whoever's worker it is, the main daemon now keeps one free place for it alone, for 10 minutes after its last turn, its take or its last
  refused start (`ADMISSION.SLOT_SEAT_MS`; the 10 minutes are a judgement). Others are refused with "the last free place is kept for the worker
  that holds the ffu build slot" and go back to the queue. The agent limit still holds: with every place in use the holder
  waits for the next free one. The computer's last place is never kept, and none is under memory pressure.
- **Memory pressure.** While the Mac reports `warn` or `critical`, none of this lets anything through: no new FFU build is
  placed there, nobody asleep in the slot line is woken, the main daemon starts none of the agents (FFU work or not) of a project
  whose places it keeps, and the disk is judged by the usual rules. A take reads the pressure itself. Only a Mac reports memory
  pressure, and unknown never counts as normal: on Windows and Linux the setting changes nothing.

- **Old build output.** Every minute the main daemon looks whether the disk is low or refused a worker's take (any project's: the
  refused take stands in `slots.json`), or a slot stands released with less free disk than a new FFU start needs (above; the portal's
  refusals never reach the computer). If so, it removes the stale build output inside the `target` of a slot nobody holds, by the
  low pass's own rule below and at most every 5 minutes, also while `machines.cleanup.staleOutput` is in `dry-run`
  (`machine/steadySlotTrim.ts`). It never takes a checkout or a temp folder, and a whole target
  only as said below. A slot with a holder, one freed from a
  worker while others waited, one `slots.json` does not name, or one it cannot read is kept whole. A take that waits ends it at
  its next check. A refused take counts for 20 minutes, longer only while the disk is still short. Each trim is
  in the daemon's log ("ffu slot trim") and the clean-up log (trigger `steady-slot-trim`) with the slot, the GB and why.
  `machines.cleanup.steadySlotTrim: "off"` (`set_app_config`, for one machine or all) stops it, and so does `staleOutput` `off`.
  While FFU work waits, with no old output that can go by itself and the disk still under what a start needs, it clears the whole
  `target` of one released slot, if that makes room for a build and memory pressure is normal (m3, 2026-12-29: 15.8 GB free, 17 needed in the warm 13.8 GB target, 24 of 29.6 without it). Which one is the
  pass's last step's own rule: given back at least 5 minutes ago (15 on Windows, or when a sweep freed it), nothing running from it. A git repo in it, or a file somebody saved in it (`server/savedInBuild.ts`), keeps it, and so does a folder that cannot be read; asked again right before the delete. The next build
  there is cold. daemon.json `ffuFloorMode` `warn` or `off` stops only this part.
  Without `steady_ffu`, a low pass still takes the same entries under a `dry-run` hold (`machines.cleanup.rebuildableCaches`, docs/self-recovery.md).

It does not change the slot count, the 40 GB a new slot needs, or the clean-up's own lines.

With one slot the disk can still refuse the only build: under the warning line plus 10 GB for another branch in a warm target
(plus the measured figure when that is less), and under the line plus 14 GB for a cold one. A warm target on its own branch is
never refused.

## Clean-up (`server/installLeftovers.ts`, rule `ffu-slot-target`)

The clean-up only ever deletes in a slot's `target`. It never touches the checkout, which may hold work, or the shared
clone. Nothing goes while cargo builds in the target, as `cargoTargetBusy` judges it: a cargo, rustc or linker process
names the target or runs in the checkout's process tree. A write within the settle time (15 min) in its top three levels
stops only the incremental trim and the whole removals: the stale-unit sweep still runs and spares every unit written
within the settle time (w4258: four slots in steady use, 71 GB on LothDesktop, were each written every few minutes, and a
pass on 2026-11-15 freed nothing). A target kept whole over the cap is named in every pass's kept list.

**Anything running from the slot keeps its whole target (w6240).** No sweep, no trim and no whole removal while a process
runs from the slot, as `runsFromDir` (`server/installLeftovers.ts`) judges it: a command line naming the target or the slot
(its checkout included), an executable inside the target, or a working folder inside the slot. The executables and working
folders come from `server/procPlaces.ts`: `/proc/<pid>/exe` and `cwd` on Linux, `lsof -d cwd,txt` on macOS, Win32_Process
`ExecutablePath` on Windows (which gives no working folder, so there the executable and the command line stand for it). A
process list or places that cannot be read keep the target, and `ffuSlotBusyNow` checks the same again right before each
removal, sweeps included. Why: on biscuit, 2026-11-27T00:23:32Z, the sweep took 12.0 GB of slot4's 35.0 GB target at the
15 min window, 62 of the 257 test binaries among it (`deps/redteam_race-b158fae8531a6a53`, `deps/alarms-bdd02d47710ae4cf`),
while its holder ran `python3 tools/run_tests_parallel.py` over them in the checkout; the run died with FileNotFoundError.
The runner's argv named neither the target nor the checkout, so w4258's `cargoTargetRunners` (a command line naming the
target), which let the sweep run beside a long test binary, did not see it.

**The latest build's executables are roots (w6240).** `cargo test --no-run` rewrites only the units that changed: a test
binary whose crate did not change keeps its old time and its old fingerprint, so a window measured from the newest build
(15 min over the cap) left it unreached. The sweep (`server/cargoGraphSweep.ts`) roots the newest executable of each name
in `deps/` (`<name>-<hash>`, no extension, or `.exe`), however old, and so keeps its fingerprint, its `.d`, `.dSYM` or
`.pdb` and everything it was built from. An older binary of the same name (another feature set, an older build) still goes.
Otherwise:

| When | What goes |
|---|---|
| No running or resumable worker holds the slot, nothing runs from it, and nothing was written for `ffuSlotIdleDays` (7) | the whole target |
| Every pass | the stale units (below): what no workspace unit built within `ffuSlotKeepHours` (48) of the newest one uses, and superseded object files |
| No running or resumable worker holds the slot and nothing runs from it (released, w5503) | the sweep's window starts at `ffuSlotReleasedKeepHours` (1 h): what the last worker built in its last hour, and the dependencies that used, stay warm; older variants go |
| Over `ffuSlotTargetCapGB` (16 GB), or a low pass | the sweep's window narrows to 24, 6, 1 h, then 15 min until the target fits. An incremental cache no build wrote for the settle time goes on this pass anyway, so it is not counted (w5503) |
| Still over the cap | `debug/incremental`; the whole target only when no worker holds the slot and nothing runs from it (a held one is kept and listed), and, since w8942, not when it is the machine's most recently written slot target (one warm target per machine: kept and listed) |
| A low pass (the drive under its soft threshold) | since w8942 (`ffuSlotLowMode` "trim"): a released slot's stale units, the window narrowing only until it fits the cap, and its idle `debug/incremental`, never the whole target; only `debug/incremental` of a held one |
| A low pass, the slot busy or not (w10356) | each nested target of ffu's own check scripts (`target/compat-base`, `deploy-base`, `sim-switch-b`) that no process uses and nothing wrote for an hour, by `ffuNestedTargetMode` |
| The drive under the FFU floor, on a disk with no block clones (w10379, `idleSlotCacheFloorMode`, `warn` by default) | idle light folders' tool caches (`cache/slots/agentN`), the longest untouched first, one at a time until the floor is met; made again when a worker starts there (worker-root.md) |
| The last step of any pass, the drive still under the FFU floor (w10337, `ffuFloorMode`) | released slots' whole targets, the longest unwritten first, one at a time until the floor is met |
| A critical pass (below the pool's `disk_critical_gb`), or `ffuSlotLowMode` "whole" | the whole target of a slot no running or resumable worker holds, as before w8942 |

**Room for FFU work (w10337).** Placement refuses FFU work under `cargoFloorGB` (30 GB), but low passes began at 20 GB, so on
2026-12-23 m5, m3 and biscuit sat at 10 to 28 GB free with free agent seats and nothing cleaned until somebody asked. Now:

- On a computer with ffu slots low passes start under **45 GB** free on the sandbox drive (`ffuRoomLineGB`: the 40 GB a new
  slot needs plus 5 GB, what m5 lost in 15 min that day; on a drive under 180 GB a quarter of it, never under 35 GB). Such a
  pass runs by the low rules, so between the soft threshold and 45 GB package caches unused for a day, idle runner units and
  stopped sessions' caches go too. Above the floor a held slot is trimmed as on any pass and `ffuSlotLowMode` "whole" takes
  nothing; and after a pass that freed under 1 GB the next low one comes in an hour, not 15 min. The soft threshold itself stays
  as configured: people, the disk meter, `ff-leftovers` and the slot caches go by it alone.
- A request refused only for disk asks that computer for a low pass at once, at most every 10 min per computer
  (`server/diskRefusals.ts`), and one that ended under 5 min ago is not repeated. The portal logs
  `disk refusal (w10337): <request> on <computer>: <why>` once an hour per request and computer: count these.
- The pass's last step (`server/ffuFloor.ts`): still under the floor after everything safer went, it takes released slots'
  whole targets, the longest unwritten first, and reads the free space again after each. A slot held by, or freed from, a
  worker that runs or can resume, one with a process in it and one just written are never in its plan, nor is any when the
  process list came back empty. Each is checked again before it is measured and right before it goes. It runs in passes that
  remove stale output (`staleOutput.mode` "on").
- Under the floor a slot kept because a build ran is judged again every 2 min (`ffuBusyRetryMinutes`, 5, otherwise).
- "Just written" is 15 min since the last write or the release, whichever is later, and 5 min for a slot its worker gave back
  (no holder, no `freedFrom`; 15 on Windows, which does not say which folder a program works in). A pass that keeps a released
  slot for it says so in its `held` list (`written or released 3 min ago, within the settle time`).
- Under the floor the last step also runs between passes, every 2 min (`machine/ffuFloorRetry.ts`), with the same plan and the
  same checks; not beside a pass, nor while a timed run holds clean-up, nor in `warn`. What it took is a clean-up log entry with
  the trigger `ffu-floor-retry`. (On m3 on 2026-12-23 two released slots settled between the passes of 18:07Z and 18:17Z, and a
  worker had to remove their 20 GB by hand at 15 GB free.)

- **Each computer reserves what its own builds add** (`machine/ffuSlotAdmission.ts` `measuredBuildGB`). On m3 on 2026-12-24 one
  normal pull request added about 18 GB to a slot let in for 10, and the drive fell from 31.7 to 14 GB free in 12 minutes. On
  biscuit a hand-over adds 0.2 to 9.2 GB. `ffu-slot release` now writes what the hand-over's builds added to the slot's target
  (`growth` in `slots.json`: the last 12 within 14 days, those of 1 GB or more; a cold slot's builds and a size walk cut off are not written). From four on,
  their upper quartile, at most 24 GB, is what a take needs when that is more than the 14 GB (new or cold slot) or 10 GB (other
  branch) rule; a warm slot of the taker's own branch still needs nothing. The most recent odd session alone never sets it.
  With no other build writing, a take that fits the 14 or 10 GB rule asks the clean-up for the measured room once and then goes ahead, and the next one is told of the
  whole measured figure: else a computer that cannot be cleaned up that far would refuse FFU work until the figure is a
  fortnight old. Over 14 GB the slot report carries it (`buildGB`): the clean-up's floor goes by it (at 18 GB with the 15 GB
  warning line 33 GB, not 30), and so does placement while a build started there still writes or a worker is on its way.
  A holder that goes without a release writes nothing. Way back: `ffuTakeAdmissionMode` `warn` or
  `off` (no take waits, no floor rises).

- **One build cannot fill the drive** (`machine/slotGrowthStop.ts`, daemon.json `slotGrowthStopMode`). On m3 on 2026-12-24 one
  command of a worker built, tested and built again for ten minutes: slot1's target went from 15.6 to 34.6 GB and the drive from
  45 to 3 GB free. No sweep may touch a target while something runs in it, and the take had been admitted with 14 GB reserved.
  Two steps, looked at every 30 s:
  - Under the critical line (`diskCriticalGB`, 10), the cargo that compiles into the largest target over `ffuSlotTargetCapGB` is
    ended, one slot a minute. Nothing is deleted and its finished units stay. Only a worker's cargo is: its environment
    names a worker's session of this install folder, it is no younger than the compiler it runs, and its start time is read
    again right before each signal. A person's cargo, one that only runs tests, a slot within the cap, a CI runner's build and a
    build outside the slots are never ended.
  - Under the floor (`on` only): a slot over the cap that was compiling in the last 15 min is given to the busy re-check every
    30 s, not every 2 min: the gap between two commands of a worker lasts 1 to 28 s (measured on m3's slot1). Same rule, same
    checks; a pass and the floor step go first, and a slow try rests five times what it took.

  `on` is the default since 2026-12-25 (a day in `warn` on all six computers named no build). `warn` only logs
  `slot growth (w10337, warn-only): would end ...`, once per build; `off` looks at nothing. A child daemon measures nothing (below). A value
  it does not know counts as `warn`. A timed run is left alone as by a pass. Read at the daemon's start; each act is a clean-up log entry with
  the trigger `slot-growth-stop`. Way back: `warn` or `off`. Not covered: several slots that each stay within the cap can still
  fill a small drive between them, and a slot over the cap grows freely above the critical line.

  **A build of another project's worker** (w11819, `machine/slotGrowthHand.ts`, daemon.json `slotGrowthHandMode` of the main
  daemon). The main daemon ends its own portal's workers' builds alone (w11563), and it alone measures: its own slots, and under
  the critical line the slots of projects with an install folder of their own. A build of any other worker goes, in the answer to
  the 15-second report, to the project daemons that share that folder. Each looks for itself: the same process by its start time,
  still compiling into that slot of its own install folder, a worker of its own portal, the drive still under the line. Then it
  ends the cargo, and writes its own log line and clean-up entry. The main daemon's own workers' builds go first and wait for
  no hand-over. It is the same for a daemon in the main program (w11567).
  - `warn` is the default: both daemons log `slot growth (w11819, warn-only)` once per build and nothing ends. `on` ends; `off`
    asks nobody. It is never more than `slotGrowthStopMode`: `warn` or `off` there stops it here too.
  - Why not `on` yet: one cold build stays under the cap (5.5 to 14 GB measured), but a slot in use for hours holds 20 to 24 GB,
    so on a full drive an ordinary build can be the one named. The log lines of a day say how often.
  - A project's daemon that does not run, or does not ask within 45 s, has its build left running; the log says so, and the next
    slot has its turn. No other daemon stands in for it.
  - The worker sees its cargo end by a signal, with its finished units kept, and the `[disk critical]` notice at its next step.
  - Way back: `slotGrowthHandMode` `off`, read at the main daemon's start.

  A sweep of a target's stale units (any of them) asks again every second or so whether something runs in the slot
  (`MEMBERS_RECHECK_MS`, server/cleanup.ts): a big one takes many seconds, and a build that starts meanwhile keeps the rest.

  A slot given back (by its worker's `ffu-slot release`, which refuses while the checkout holds work, or by the daemon for a take cut off or a start refused) is nobody's: its target
  goes though that worker still runs or waits on CI. One a sweep freed counts as that worker's until it neither runs nor can
  resume. (Until 2026-12-23 a release did not count, and two released slots on m3 kept 21 GB at 13 GB free.) What cannot be told keeps the target too: `slots.json` unreadable or silent about the slot, the portal's
  list of waiting workers not here yet, a link on the way to the folder.
  Once a target is renamed for its delete, all of that is asked a last time: a slot taken, or a program started, in that moment
  gets the folder back under its name (`putBackIfUsed`, server/cleanup.ts), with nothing in it deleted.
  This holds for the floor step only: under the critical disk line, and by the 7-day idle rule, a released slot's target goes
  whoever used it last.

daemon.json `ffuFloorMode`: `on` (the default), `warn` (the last step only logs `ffu floor (w10337): … warn-only, would remove
…`; the line, the asked passes and the 2 min re-check of busy slots run, the last step between passes does not), or `off` (neither). `warn` and `off` are the way back, at the next
daemon start; a mistyped value warns. On a computer with `machineConfig: "enforce"` set it in the machine config file's `daemon`
section too (docs/machine-config.md): an update drops a daemon.json key that file lacks. A timed run still holds a pass while
more than 20 GB is free. What it took is in the daemon log (`ffu floor (w10337): … removed N of M`) and the pass's removals.

**Trim, not whole (w8942).** On m3 every low pass took a released target whole (15.0 GB at 01:33Z, 12.8 GB at 02:53Z and
9.7 GB at 08:49Z on 2026-12-07, daemon.log), so each next take built cold and wrote 12 to 22 GB within the hour, the disk
falling about 10 GB in 8 to 16 min (w8725). A dry run of the graph sweep on m3's slot2 (15.7 GB, 2026-12-10) kept 810 of
1346 units, 13.7 GB, at every window from 48 h to 15 min: one build's live set fits the 16 GB cap. It did not always: the
over-cap rule took slot2 whole at 19.9 GB on 2026-12-07, so a target still over the cap after its trims is kept when it is
the machine's most recently written one. Three slots at the cap is 48 GB at most, and below the critical line the whole
targets still go. daemon.json `ffuSlotLowMode` ("whole") switches back at the next daemon start; the daemon's start line says
which mode runs.

**Nested targets of a busy slot (w10356).** A slot with a build or a test running keeps its whole target (w6240), and on m5 on
2026-12-23 all four slots were busy: a low pass at 12 GB free took nothing. ffu's check scripts (`tools/check_snapshot_compat.sh`,
`rolling_deploy.sh`, `sim_switch.sh`) keep whole cargo targets inside the slot's, 0.4 to 1.8 GB each. No other
build reads them, and of ffu's tests only `sim_switch` and `rolling_deploy`, handed the server built there. A low pass takes one
as an item of its own when all of these hold, checked in the plan, again right before the rename and once more after it, each
time on a fresh process list:
- no process names it (a relative or Git Bash path too), runs from it or works in it;
- none of its own users runs anywhere on the machine. For `compat-base` that is `check_snapshot_compat.sh` alone. For `deploy-base`
  and `sim-switch-b` it is `rolling_deploy.sh`, `sim_switch.sh`, a test of the same name (its compile too), or a `cargo test` that
  names `ffu-server` (one of the whole workspace does not count: most busy slots run one, and the test that reads the folder is
  seen by its own name once it starts);
- no `bash.exe`, `sh.exe`, `cargo.exe` or `ffu*.exe` runs whose command line Windows will not show;
- nothing in it was written for `ffuNestedSettleMinutes` (60);
- the process list was read and is not empty;
- it carries cargo's `CACHEDIR.TAG` and holds no link.

A use found after the rename gives the folder its name back, so a script that starts at the last moment keeps it. What is left
is a script that starts, and reads the folder, between the look and the put-back (a rename and one process listing, some seconds on Windows): that run fails and its next one rebuilds. The next run of a script always builds its own again.

daemon.json `ffuNestedTargetMode`: `on` (the default since m5's first low pass in `warn`, 2026-12-23 12:16Z at 17.6 GB free, listed
eight of them, 12.7 GB, unwritten for 66 min to 7.4 h), `warn` (listed only; a mistyped value too), `off` (the way back, at the
next daemon start). On a machine with `machineConfig: "enforce"` set it in the machine config file's `daemon` section as well
([machine-config.md](machine-config.md)): an update takes a key the file lacks out of daemon.json, and unset means `on`. The start line says which runs.

A slot's own `target/` without cargo's CACHEDIR.TAG (w10337) is judged like a tagged one when it holds `.rustc_info.json`, a
profile folder with `.cargo-lock`, or a tagged target. Cargo tags only a folder it makes itself: `check_snapshot_compat.sh`, run
first in a slot whose target is gone, makes `target/` as the parent of `target/compat-base`. daemon.json `ffuUntaggedTargetMode`:
`on` (the default), `warn` (a pass lists what would go; a mistyped value too), or `off` (the way back, at the next daemon start: kept, as before
w10337). A kept one is named in a low pass's log. A `target.ffclean-<ms>` a failed delete left in a slot goes like a `target.gone-<ms>`,
whatever this switch says (the clean-up made that name itself). On a machine with `machineConfig: "enforce"` set the switch in the machine config
file too, as for `ffuNestedTargetMode` above. `ff-leftovers check` judges by the default, not by daemon.json.

The clean-up keeps a clone or worktree in any target of a slot (its own, tagged or not, a stray, nested or set-aside one) that holds work
no remote has, with the folders it lies in (w10337). The slot's own target is then not taken whole, only its stale units; the log names the repo.

**Dead FFU build output and replaced tools (w10361).** Three gaps missed ~10 GB on LothDesktop:
- **Renamed-for-deletion targets (`target.gone-*`, `ffu-slot-gone-target`).** `setTargetAside` renames a released target to `<slot>/target.gone-<ms>` for deletion, so clean-up and `ff-leftovers` now judge it by processes using that `target.gone-*` folder itself (never processes using the live slot or `slot/target`) once settled for `lowCacheSettleMinutes` (15 min), with or without `CACHEDIR.TAG`.
- **Old FFU runner `_work/_temp/*` entries (`ffu-runner-temp`, daemon.json `runnerTempMode`).** Individual entries inside `<root>/ffu-runners/<runner>/_work/_temp/` that predate the current job's start time (minus a 15 min margin, read from the listener `_diag` log) and that no process uses are pruned even while `Runner.Worker` runs a job (runner internal `_github_*` / `_runner_*` folders are skipped while busy, and an unreadable listener log skips `_temp`). Default: `on` (enforced after LothDesktop's warn-first passes on 2026-12-23 17:55Z and 18:01Z listed 7 stale entries, ~3.7 GB, untouched 17–23 days, with zero false positives); `warn` lists only (a mistyped value too), and `off` is the way back.
- **Replaced tool copies (`old-tool-copy`, daemon.json `oldToolsMode`).** `<root>/tools/<tool>.old-<ts>` (with the live `<tool>` present) and `<root>/cache/uv-old-<ts>` at least 1 h old by the timestamp in their name once nothing runs from them. Default: `on` (enforced after LothDesktop's warn-first passes on 2026-12-23 17:55Z and 18:01Z listed 3 `uv.old-*` copies, 96 MB, 2–12 h old, with zero false positives); `warn` lists only (a mistyped value too), and `off` is the way back.
- **Windows dangling junctions in `removeTree`.** On Windows ReFS Dev Drives, `lstat` returns `ENOENT` on a dangling `\??\Global\...` junction while `readdir` still lists it, so `fs.rm` fails with `EPERM`/`ENOTEMPTY`. `removeTree` now clears links/junctions via `removeLink` without following them on retry, and `ff-leftovers remove` uses `removeTree` and names the failing child path on `EPERM`/`EACCES`.

**The bound (w5503).** A released slot's target goes back to its last worker's last hour of builds within an hour of the
release, and to nothing after `ffuSlotIdleDays`; any slot over the cap is swept down to that slot's 15 min of builds, and
an unheld one goes whole if it still does not fit. A held slot over the cap after that is named in every pass's kept list.
The rule runs on every hourly pass (the daemon's `cargo-cap` scope), not only on the daily stale pass or a low one: after
#1148 deployed, LothDesktop's 05:34 UTC hourly pass on 2026-11-25 never looked at slot2 to slot4 (25 to 35 GB each, 11 to
21 GB of it idle `debug/incremental`), because the rule ran only in the full plan (`server/installLeftovers.ts`,
`ffuSlotTargets`).

**A busy target is judged again between passes (w6290).** A pass keeps a slot's whole target while a build or a test runs
in or from it (`cargoTargetBusy`, `runsFromDir`): a rustc reads the rlibs it links, and a running test executable's
siblings are files no unit graph sees in use (w6240). It also keeps one written within the settle time. On LothDesktop the
slots build most of the day, so the next hourly pass often met the same slot busy again: on 2026-11-26/27
(`cleanup-log.jsonl`) slot1 to slot4 were kept at 16.1 to 20.4 GB on 7 passes, and slot4 stayed kept from 15:48 to 17:59
UTC before a pass swept 15.6 GB of it. Now every slot a pass keeps for one of those reasons is planned again, alone, every
`staleOutput.ffuBusyRetryMinutes` (5) until the next pass is due (`machine/ffuBusyRetry.ts`, the `ffu-busy-retry` scope of
`planInstallLeftovers`). The rule is the same one, so the re-check never takes more than an idle pass would. Still busy, the
slot is kept again and stays watched. Once idle, the re-check plans what the pass would take then: the stale units, then
`debug/incremental` over the cap. Each removal still asks `ffuSlotBusyNow` right before its rename.

`staleOutput.ffuBusyRetry` sets the mode. `on` is the default: it removes, and only while the stale-output mode is `on`
too. It shipped as `warn` first (docs/worker-fence.md): on LothDesktop on 2026-11-27, 05:00 to 21:36 UTC, the warn mode logged
3 plans (3.1, 4.9 and 10.3 GB), each made after the build had stopped and each the same unit-graph sweep an idle pass makes,
so zero bad plans. BEAST and biscuit ran warn the same day and logged 5 more plans by the idle-pass rules (read by w6537's
review); one of them, biscuit slot4 at 08:47, was a whole-target take of 27.5 GB, by the rule that removes a target still
over the cap after its stale units and incremental cache once nothing was written in it for the settle time. `warn` logs `would remove` lines to the clean-up history (`portal_logs cleanup`, trigger `ffu-busy-retry`)
and removes nothing. `off` stops the re-check. Planning can take minutes, so right before it removes, the re-check asks again
whether a pass has started; if one has, it removes nothing and the slot stays watched (w6304's review, point 4). Pruning by age inside a busy target was rejected
because a running rustc or test run can need any file in `deps/` whatever its age. The age window that is safe is the
unit-graph sweep's, and a pass already runs it whenever nothing runs in the target.

Recovery needs no person. A unit removed by mistake is one cargo rebuilds on the next build in that slot, as it does after
any sweep. Setting `ffuBusyRetry` to `off` (portal config `cleanup.staleOutput`) turns the re-check off.

**Released targets first (w6044).** A pass plans and removes the released slots' targets before every slower step (the
`ffu-slots` scope, `cleanupPass`'s `first` step in `server/staleOutput.ts`): a slot no running or resumable worker holds and
nothing runs from, taken whole only. On a low pass a settled one goes, with no sweep or size walk; on any other pass one idle
`ffuSlotIdleDays`. Since w8942 a low pass above the critical line takes none whole here: the first step's second part
(`ffuFirstSweepMode` on) or the later step trims them. Sweeps, trims and over-cap verdicts stay with the later `cap` or `stale` step (and the first step's second
part below, w8522), and a held slot is never touched in this part. Right before each rename `ffuSlotBusyNow` (`server/installLeftovers.ts`) reads `slots.json` and
the process list again: a slot taken since the plan (holder or take time moved), a cargo build or a program in it, or an
unreadable state keeps the target. With the stale-output mode `dry-run` the step only says its plan; `off` skips it. The
daemon logs `clean-up: ffu slots first (w6044): N item(s) planned in S s, M removed (G GB): ...`. Why: on BEAST,
2026-11-26, three released targets held 190.6 GB (49.2, 57.7 and 83.6 GB) while no pass had finished since 2026-11-25
04:09Z; the 09:10Z low pass was cut off 4 min into its `regular` step, before the ffu rule ran in its `stale` step. Stage 1
(#1353) only said the plan; stage 2 removes it.

**Slots' stale units in the first step (w8522).** With daemon.json `ffuFirstSweepMode` `on`, the first step gets a second
part (`cleanupPass`'s `firstSweep`, scope `ffu-slots-sweep`), planned only after the first part's released targets are
removed, so its slower planning never delays them. It gives every slot the first part did not take whole, held or released,
the later step's verdicts: the stale-unit sweep (`server/cargoGraphSweep.ts`, units no live fingerprint names), the
incremental trim and the narrowed windows over `ffuSlotTargetCapGB`. On a low pass it is the low stale step's rule: every
slot it looks at, held ones included and whatever their size, keeps only the units a workspace build used in the last
15 minutes. A slot a cargo build or a program runs in is kept and noted for the busy re-check (`ffuBusyRetry`). Its items
get the same re-check right before the rename as the cap step's (a program running from the slot, or on macOS and Linux a
process whose working folder is in it); on Windows, which reports no working folder, a build that starts after the plan
and whose command line names neither the checkout nor the target is not seen again, as in the cap step today. `warn` (the default) plans the same
and only logs it: `clean-up: ffu slots first, sweep (w8522): N slot item(s) listed, none removed: ...`. `off` skips the part.
The daemon says the mode in its start line. Why: on m3, 2026-12-05 22:36Z to 2026-12-06 00:42Z, three passes in a row were
cut off by daemon updates in their `regular` or `own` step (29, 36 and 59 min in) while all three slots were held, so the cap
step never ran; the targets grew to 10, 25 and 15 GB and the disk fell from 30 to 10 GB free in about an hour (w8520).
Recovery: set it to `off` and restart the daemon; a unit swept by mistake is rebuilt by the next build in that slot. From the portal: `ops_worker machine_update` with `ffu_first_sweep: "off"` (w8623; `"on"` and `"warn"` the same way), which writes daemon.json for the daemon's next start.

**A slot's stale units go when it changes hands (w8544).** `ffu-slot take` sweeps the slot's target right after it claims a
slot whose `lastHolder` (the session that last took it, kept after a release or a sweep frees it) is another session (`machine/ffuSlotTakeSweep.ts`), before the new holder gets its environment: every reuse
passes through a take (after a release, after the daemon's auto sweep frees a stale slot, a take that frees a stale holder),
the claim keeps every other session's take off the slot, and the new holder has not built yet. It is `planCargoSweep` with the released
window (1 h, `ffuSlotReleasedKeepHours`' default: units the last holder built within 1 h of its newest stay), sparing what was
written in the last 15 min, plus `debug/incremental` once idle that long. A slot a cargo build or a program runs in is kept
whole, as the clean-up pass keeps it (the process list is `machine/unity.ts` realDeps', with a pgrep and lsof fallback on macOS below; one that fails or is
empty keeps it whole), and a running program's units are pinned. daemon.json `ffuTakeSweepMode` (every OS): `warn` (the default) logs what it would
take, `on` takes it, `off` does nothing; the daemon sets `FF_FFU_TAKE_SWEEP` for its brokered takes and every agent, and says
the mode in its start line. It also writes the mode to `<root>/ffu-take-sweep.json`, which every take reads first: agents' hosts outlive a daemon restart and keep their old environment, so the file is how a flip back to `off` reaches them (as w7100's `checkout-pin.json`). Where the take sees only part of the machine's processes, `on` only plans and says why: on Windows below Medium integrity (a Low agent's own take, without the lease) the process list misses every Medium process (the daemon, a Medium agent's build, a person's shell); on Linux inside a `writeLock` Landlock domain a process outside it refuses a read of its working folder (EACCES), so a test runner working in the slot that names no target is not seen; a localised Windows, whose label `integrityOf` does not read, only plans too. A take the daemon brokers under `ffuSlotLease` runs outside the fence and sweeps. A take run outside FF Factory (no `FF_FFU_TAKE_SWEEP`) sweeps nothing. On macOS inside the worker fence `ps` is refused ("operation not permitted", w8585 on m3), so the take lists processes with `pgrep -alf .` (command lines; `-a` keeps the take's own ancestors in) and `lsof -R -d cwd` (parent pids) instead (w8651); before that every agent's take on m3 said `kept whole: the process list could not be read`. With no process list at all, `warn` still plans and its line carries `view partial: the process list could not be read, so on would keep it whole` (before the ` (from …)` part), so its bytes can be checked; `on` keeps the slot whole. Checking a warn line against a count of older-hash files per crate name (w8520's `dups.py`) overcounts: on m3 at 09:43Z all 3.12 GB of slot2's and 2.04 GB of slot3's older-hash files were units a build of the last hour still uses (one crate built with two feature sets or for the host and the target has two hashes), and the sweep's 0.06 GB for slot2 was exactly the files with no fingerprint. One line per take goes to the taker and to `<root>/ffu-sandboxes/take-sweep.log`: `ffu-slot take
sweep (w8544): slotN [mode] would take|took K stale unit(s) of N, ...: E entries, G GB; plan P ms[; delete D ms] (from <last holder>, cargo home same|changed)`; K counts units outside the window, some of which the 15 min settle still spares. It runs as
its own process with a limit of 45 s in `warn` (a take runs inside an agent's 2 min tool call) and 120 s in `on`, so a slow disk delays a take by at most that and never fails it; a sweep stopped at the limit or ended by an error is logged by the take. Why: the clean-up pass
skips a slot while a build or a program runs from it and keeps 48 h of units under the cap, and m3's slots are almost always
busy: its 02:49Z pass on 2026-12-06 planned nothing while about 10 GB of units under older hashes sat in them (w8541 took them
by hand). Each holder builds with its own `CARGO_HOME`, which is part of cargo's unit hash, so the last holder's units are dead
weight to the next one when the home changed (the line says whether it did: under the lease and for a sandbox's own reused home it stays the same, and then the 1 h window may take units the next holder could reuse); a per-slot cargo home (`ffuSlotLease` `on`) would leave fewer of them. Recovery: `off` and restart
the daemon (the file reaches running agents); a unit swept by mistake is rebuilt by the next build. From the portal: `ops_worker machine_update` with `ffu_take_sweep: "off"` (w8623).
A project's daemon takes the main daemon's `ffuTakeSweepMode` (w11648): it was written `off` there, so a take by a project's worker swept nothing whatever the computer's setting. A worker whose host started under the old `off` keeps it until that host restarts.

**While a worker asks for a slot the disk cannot hold, placement sends no new FFU worker there (w10073).** It counts one only
while it is asking (seen within 3 minutes of the slot report, w10337): one that stopped keeps its place in line for 30 minutes,
but no longer holds the computer back. The take itself still judges the disk (below).

**Builds that have started reserve the disk they still have to write (w10337).** On m3 on 2026-12-24 three workers placed
within 6 seconds were each given an empty slot at 39.1 GB free with "no other build writing", and their builds took the disk to
8 GB. The daemon takes a worker's slot before the worker starts, so the running list in cleanup-facts.json did not name the
other holders, and the take's sum left them out. A holder whose take is newer than that list, or under 2 minutes older, now
counts as building in that sum. Placement counts them too: the slot report's
`pendingGB` (sent where admission is `on`) and 14 GB (or the computer's measured figure) for each FFU worker placed there that holds no slot yet come off the free
space before the floor (30 GB, or more by that figure) is checked, so further FFU work goes to another computer or stays Queued.
Only a worker about to build counts as holding no slot yet: one started in the last 30 minutes and still in its turn that has not
given its slot back (`released` in the slot report), or one that asked for a slot within 3 minutes of the report. The daemon asks
for each ffu worker it starts, so before this one resumed only to read its CI, and refused, held 14 GB for 30 minutes after it
finished (m3, 2026-12-24 06:47Z). The portal's log says `disk hold (w10337): <computer>: <why>` with the workers counted, every
10 minutes while such a hold lasts: count these.

**A take is admitted by the disk its cold build needs (w8726, part of w8623).** The 40 GB check above covers only a NEW slot,
yet a take of an existing slot whose target is empty, or was emptied by the clean-up, starts the same cold build: on m3 on
2026-12-06 two or three cold builds started together and took the disk under its 10 GB critical line (17:18Z) before any
clean-up pass could act. So before `takeLocked` hands a slot over (before any rescue or reset), `admit`
(`machine/ffuSlots.ts`, numbers in `machine/ffuSlotAdmission.ts`) works out:
- **what the hand-over is likely to write**: nothing for a target of 3.5 GB or more on the taker's own branch (a warm slot,
  never refused); else a cold build less what the target holds, and on another branch at least **10 GB** (w10356): three
  targets on m5 (9.6 to 11.2 GB) grew 7.7, 9.5 and 9.6 GB after such a hand-over on 2026-12-23, counted until then as 2.8 to
  4.4 GB, and a full one as nothing. A target a sweep shrinks after the take counts on from its smaller size, never for less. A cold build is **14 GB, measured on m3 on 2026-12-06**
  (11 to 14 GB into a fresh target; 20 to 24 GB over a long session), **a guess on every other machine**. The target is
  sized by a walk of at most 2 s that follows no link and counts a hard-linked file once; a walk cut off counts as a full
  target, so a slow disk never makes a take look like a cold build. A size is reused for 2 min while the target folder's mtime is unchanged
  (a taker in line looks every 30 s). The other holders' targets are walked only when the slot has a need.
- **the room**: free disk, less what the other live holders' cold builds still have to write (a holder counts for an hour
  after its take, a guess from m3's three cold builds taking 22 to 40 min, and at most what its take was judged to need:
  a warm take of its own branch adds nothing, unless its target has shrunk since, as a clean-up that emptied it makes the
  build cold again; a take that was refused records nothing), less the machine's warning line
  (cleanup-facts.json `warnFreeGB`, the pool's `diskWarnGB`, else 15 GB).

A slot the worker already holds is never judged. When it switches to another branch (or its checkout is made again), its
take is dated anew, so the others' sums count its build for an hour from the switch, and the record of the need its last
hand-over was judged goes, since the switch was not judged (w8948). A slot a sweep freed and gives back is judged like any
hand-over and dated anew. With several free slots, the first that fits is handed over. daemon.json `ffuTakeAdmissionMode` (every OS):
- `warn`: refuses nothing. Every judged hand-over writes one line to `ffu-sandboxes/take-sweep.log`
  (`<iso> ffu-slot w8726 admission (warn): fits|would wait|warm, nothing to check: needs N GB, M GB free (...) for <session>`),
  and a would-wait one is said to the taker too. GB are printed with one decimal, rounded the verdict's way (a refusal shows
  free disk and the room rounded down and the need rounded up, a fit the other way round), so a line never reads "needs 14,
  14 left" beside "would wait" as m3's whole numbers did on 2026-12-07 when the room was 13.5 to 14 GB (w8782, w8948).
- `on` (the default on every computer since w10363, lothsahn 2026-12-23: "Yes, make it wait on every computer, as the m3
  already does."; every install and update raises a machine to it): a take that does not fit first asks the daemon for the ffu first clean-up step (the released slots' targets,
  w6044/w8603; `CleanupRunner.firstForTake`, at most every 5 min, only with the stale-output step on, never beside a pass
  still in its own first step, nor during a timed run's hold above its floor, and only for a session that slots.json shows
  in line refused for disk), and looks again only when the step freed something. Still short, it answers as "no free
  slot" does: exit 4 with the reason and the GB numbers, and the taker keeps its place in line, so `ffu-slot take --wait`
  queues it, and `--wait N` (or `--wait=N`) keeps its N minutes across the ask. A taker waiting for disk (`disk` in the line) sets no slot
  aside, but while it still asks every later take with a need waits behind it, whatever the free slots or the slots that
  can be made (it needs the same room; w8597's order stands): only a warm take of its own branch, which needs none, goes
  past it. The log gets a `waits` line when the wait starts (and in the worker's own process one more, `waits (after the
  first clean-up step)`) and one `fits` line when it ends, so a wait's length is the time
  between them. The step takes released slots' targets only, never a live holder's; one of them may be the very slot the
  taker wanted, which then needs its whole cold build, so the step helps through the other released targets it frees.
  A worker already holding a slot, at the machine's limit, whose free slots none fit waits too: its own clean slot is not
  switched instead (accepted, fifth review).
- `off`: no check.

The daemon sets `FF_FFU_TAKE_ADMISSION` for its brokered takes and every agent, says the mode in its start line and writes
`<root>/ffu-take-admission.json`, which every take reads first (as `ffu-take-sweep.json`). A take run by hand outside FF
Factory checks nothing. Recovery: `off` and restart the daemon. From the portal: `ops_worker machine_update` with
`ffu_take_admission: "warn"` (or `"off"`, `"on"`), which writes daemon.json for the daemon's next start; a lowering is kept in
`machineStandardKeep`, so later updates leave it there until `"on"` is given again. What it cost on m3 (measured from its
`take-sweep.log`, 2026-12-10 to 12-23): 37 waits with a recorded end, median 16 min, mean 32, longest 199.

**Alone during a pass that is not low (w6044 stage 3).** A low-space tick, an asked pass or a critical one that meets a
pass in flight that is not low (an hourly one) runs the first step alone, at low (`CleanupRunner`'s `firstAlone`,
`server/cleanup.ts`; the daemon's `ffuFirstAlone`, `machine/daemon.ts`): a tick at most every 15 min, a hold (a timed run)
deferring it as it defers a pass. Before it, the runner dropped both (`if (this.running) return undefined`), and the hourly
pass's own first step had run with the 7-day idle rule: on BEAST, 2026-11-26, hourly passes ran 59 to 72 min back to back
(13:22-14:12, 14:13-15:14, 15:16-16:28Z), so six asked passes were refused "already running" (w6115) while a released
slot2 held a 78 GB target. The daemon logs `clean-up: ffu slots first, alone during a pass that is not low (<trigger>, ...)
(w6044): ...`. Stage 3a (#1384) only said its plan; stage 3b removes it with the stale-output mode on (dry-run says it,
off skips it), and writes what it freed to the clean-up history (`cleanup-log.jsonl`, `ffuFirstAlone: true`).

**Alone beside a low pass too, past its own first step (w8603).** A low pass's own first step runs once, at its start.
Once the pass is past it (its step callback names a later step: `own`, `regular`, ...), a low-space tick (at most every
15 min, counted from the pass's start) or an asked or critical pass runs the first step alone beside it as well. The
daemon logs `clean-up: ffu slots first, alone during a low pass past its own first step (w8603) (<trigger>, ...)`, and the
history entry carries `duringLow: true`. Why: on m3, 2026-12-06 (its daemon.log, read by w8605), an asked pass from 02:49Z
and a low pass from 03:42Z sat 51 and 62 min in their `own` step until the 03:41 and 04:44Z deploy restarts cut them off,
and a low pass from 06:29Z ran on past 07:42Z with the disk at 10 to 15 GB free. Beside those low passes nothing ran the
first step, so a target released after a pass began stayed until a pass finished, which a restart about every hour kept
from happening. On m5 an asked pass at 06:50Z was refused "already running" with 8.9 GB free.

The sweep and the trims that go with one pass are one clean-up item. Before w5503 the incremental trim, an item inside the
swept target, was dropped from the plan, so a slot swept on every pass kept its cache. Measured on LothDesktop at
2026-11-25 04:40 UTC, before w5499 reached it: the slot targets were 4.1, 19.2, 32.1 and 25.6 GB. Of that, 0, 6.5, 19.9
and 12.4 GB was `debug/incremental`, leaving 4.1 to 13.2 GB without it. A dry run of the sweep freed 0 GB from every slot
at the 48 h window, and 8.8 GB (slot2) and 1.4 GB (slot3) at 1 h. A cold workspace test build costs 366 s and an edit
rebuild 150 to 179 s, both with incremental off (measured on BEAST, w5499). So the sweep keeps the
dependencies of the last build rather than taking a released target whole.

### The stale-unit sweep (`server/cargoGraphSweep.ts`, w4258)

Cargo never deletes what an older build left: every feature set, profile and dependency change makes a new unit
(`<crate>-<16 hex>` in `deps/`, `build/`, `incremental/` and `.fingerprint/`) and the old one stays. The sweep is a mark
and sweep over cargo's own records. Each unit's `.fingerprint/<pkg>-<hash>/<kind>.json` lists the fingerprints of the
units it was built from (`deps: [[id, name, public, fingerprint]]`, a bare u64 past a double's precision, so the parser
quotes it first), and its `<kind>` file holds its own fingerprint (the u64's little-endian bytes in hex). The roots are the
workspace's units (`local` holds a `CheckDepInfo`) built within the window of the newest one, plus any unit a running
program names. Everything they reach stays however old; the rest goes, except anything written within the settle time.
On macOS rustc also keeps each unit's codegen objects (`*.rcgu.o`) in `deps/`, and every rebuild leaves new ones beside
the old: an object goes when it has one link (incremental hard-links the objects it reuses) and is over 10 minutes older
than its unit's newest other artifact. One clean-up item lists every entry (`members`), so the log has one line per
target, and an entry in use is skipped alone.

Why 48 h and 16 GB (measured, m5, 2026-11-14, a dry run of the sweep): ffu slot2's target, 8.7 GB with one day of work,
was all live (1308 of 1308 units). Slot3's, 13.3 GB after a week, had every unit live at 48 h and 24 h, but 2.86 GB of
superseded object files; at 6 h 3.68 GB would go, at 1 h 5.25 GB. A fresh target is 5.5 to 6.8 GB (BEAST), and a live
debug profile 4 to 11.5 GB on m5, so 16 GB keeps about two configurations warm and the narrowing windows reach it before
the incremental cache or the whole target is touched. The sweep of an 11.5 GB profile read 2193 fingerprints in about
1 s. The per-worker `cargoTargetCapGB` (8 GB, w3426) still applies to targets in temp folders.

### A runner's job is looked for again before its `_work` goes (w5502)

`ffu-runner-work` checks `runnerJobWhy` when it plans, but `runCleanup` renames the folder aside later, after `endStrays` and
other awaits. A rename fails on a file a job holds open; a job handed out in that gap before it opens one could still lose
its checkout. So `cleanupPass` passes `runCleanup` a `busyNow` check (`runnerBusyNow`, `server/installLeftovers.ts`): for an
item of that rule (it carries its `runner`), `runnerJobWhy` runs again on a fresh process list right before the rename, and a
job found keeps the item (`kept: a job may have started ...` in `failed`; an unreadable list keeps it too). Ben, w5499:
"Don't break a CI run that is in progress". Test: `w3502TimingRunnerCleanup.test.ts`.

### What `ff-leftovers check` and `folders` say (`server/cleanupFolders.ts` `judgeFfuSlotPath`, w4422)

A clean-up worker's `ff-leftovers check <path>`, `folders` and `remove` judge a slot's build output as the rule above
judges the whole target. Before w4422 they called a released slot's `target` and its `debug/incremental` "not a place with
an owner in the ledger" (biscuit, w4283). DELETE: `slot<N>/target`, or a path inside it, of a slot no running or resumable
worker holds (`slots.json`, what `ffu-slot list` reads; a holder that neither runs nor has a request not closed holds
nothing, as the daemon's `holderUp` judges it), with cargo's `CACHEDIR.TAG`, no running process naming the slot (cargo,
rustc, a test binary from the target, a shell in the checkout) and nothing in its top three levels written within the
settle time (15 min). The same goes for a stray `slot<N>/ffu/target` inside the checkout, where builds landed before the
w4258 `.cargo/config.toml` routing (25 GB in biscuit's slot1): only with cargo's
`CACHEDIR.TAG`, or (w5499) with the checkout's `.gitignore` ignoring `/target` and cargo's tag in a folder right
inside it: ffu's own scripts point `CARGO_TARGET_DIR` at `target/compat-base`, `target/deploy-base` or
`target/sim-switch-b`, and cargo tags only those (LothDesktop's four slots held 0.8 to 1.9 GB each there, kept as "not
provably build output"). Everything else is KEEP with the reason: a held or busy slot, the checkout and anything else in it, the
slot folder, the shared clone. A clean-up worker takes a target sooner than the daemon's 7 idle days; the next build in the
slot rebuilds it cold (minutes, not seconds). Tests: `ffuSlotCheck.test.ts`.

**A stray `ffu/target` in a held slot (w5796).** Since w5796 the daemon's `ffu-slot-target` rule takes a stray
`slot<N>/ffu/target` too (`installLeftovers.ts` `strayInTreeTarget`), and `check` agrees: whole, once no build runs in it
and nothing in it was written for `ffuSlotKeepHours` (48 h), even in a held slot, or after the settle time in a released
one. It is a build that missed the slot's own target, not its warm cache: a build started from a working folder outside
the slot (cargo reads `.cargo/config.toml` from the working folder up, not from the manifest's), or an ffu script that
named `$repo/target/<dir>` itself (before ffu PR #1154 the three scripts above did). LothDesktop, 2026-11-25: 828 MB to
1.9 GB in three held slots, two untouched for 9 days. Tests: `ffuSlots.test.ts`, `ffuSlotCheck.test.ts` (w5796).

### Named slots only (w11640)

`machine_cleanup {machine: "biscuit", ffu_slots: ["slot1", "slot2"], dry_run: true}` (`machine/ffuSlotClear.ts`; a disk
clean-up worker leaves `machine` out, its own is meant) removes the whole `target/` of the named slots and touches nothing
else: not the checkout, cargo's home, the stashes, another slot, nor any other rule's folders. It is a person's choice of
slots, so the warm-slot keep rule does not apply, and the slot's next take builds cold.

- **Names only.** A path, an empty list, or one name that is no slot on that computer refuses the whole call.
- **Checked right before the delete, under the slots' lock** (`.lock`, the one each take holds), which stays held until the
  delete ends: the slot is released, no take, release or sweep is under way, no process runs from it, its `target` is a plain
  folder, and no git repo lies in it (a bare one with everything pushed may). The checks run again after the size walk and after the rename to its
  `.ffdel` name; a slot that fails one stays (put back if it was renamed), and the answer gives the reason. A lock left by a
  stopped process is never taken over here: the next take clears it.
- **Links.** On Linux and macOS a link inside `target` goes as a link and what it leads to stays. On Windows a link or
  junction that leads out of `target` keeps the slot, with its path in the reason.
- **List-only computers.** It works with `staleOutput` `dry-run` and does not change it. `dry_run: true` lists what the real
  run would remove, with sizes.
- **Log.** Each run is one `ffu-slots` entry in the clean-up log: each folder with its size, and who asked.
- A project's own portal still answers that the main portal must be asked (w11545). A daemon older than w11640 ignores the
  message and removes nothing.

## Seven crates unoptimised (w10332)

A slot builds `ffu-server`, `ffu-client`, `ffu-headless`, `ffu-agent`, `ffu-bots`, `ffu-gateway` and `ffu-mcp` at opt-level 0
in dev and test builds, as ffu's pull request gate does (ffu `docs/ci-runners.md`, "The gate's opt-levels"). The slot's
`.cargo/config.toml` says so (`SLOT_OPT0_CRATES` in `machine/ffuSlots.ts`; keep the list equal to `FFU_CARGO_CONFIG` in ffu's
`ci.yml`). The simulation crates stay at 3, every other crate at `Cargo.toml`'s level, and release builds are untouched.

Measured on biscuit, 2026-12-24, ffu 51326b56e, 6 build jobs, exclusive bench tickets, two alternating rounds (w10612): a
one-line edit, then the edited package's test build.

| Edit | Build before | Build with the seven at 0 | Server's tests, before / after |
|---|---|---|---|
| client | 43.7 to 46.3 s | 23.3 to 26.9 s | not run |
| server | 34.3 s (one clean run) | 14.8 to 17.5 s | 66.2 to 68.0 / 66.7 to 66.9 s |
| sim | 106.1 to 106.2 s | 89.8 to 90.2 s | 66.9 to 67.5 / 66.6 to 66.8 s |

The client's tests were not timed there. In ffu's gate on loth2400 its test binaries took 53 s in all with the seven at 0 (one
run), against 40 to 88 s in seven of nine ordinary gates (the other two: 289 and 448 s).

- The price: these seven no longer hit the compile cache entries main's builds write, so the first build after a switch to new
  main code compiles them. Every other crate hits as before: sccache hashes `CARGO_*` variables, not cargo's config files.
- A dev-built `ffu` or `ffu-server` runs its own code unoptimised: time a release build.
- For one command at `Cargo.toml`'s level: `cargo test --config profile.dev.package.ffu-client.opt-level=1 ...`.

## Incremental compilation in slots (w11872, superseding w5499)

Since w11872 a slot enables cargo's incremental compilation for non-sim dev and test builds in `slot<N>/.cargo/config.toml`
(`[profile.dev] incremental = true`), while keeping the simulation crates (`ffu-sim`, `ffu-sim-base`, `ffu-sim-content`,
`SLOT_NO_INCREMENTAL_CRATES` in `machine/ffuSlots.ts`) non-incremental (`incremental = false`) at `opt-level = 3`. `ffu-slot
take` emits `unset CARGO_INCREMENTAL` instead of `export CARGO_INCREMENTAL=0` (and never sets `CARGO_INCREMENTAL=1`, which
would force incremental compilation onto `--release`, `--profile bench` / `[profile.bench]`, and override per-package
settings). Release/player builds, `--profile bench`, and PR CI (`gate` keeps `CARGO_INCREMENTAL=0`) are strictly
non-incremental and untouched.

**Performance profiling / timed benchmark runs (lothsahn, w11872):** never use incremental-compiled binaries for performance
profiling or timed benchmark runs. Profile `--release` or `--profile bench` (both strictly non-incremental); for any
dev-profile timing or profiling run, pass `CARGO_INCREMENTAL=0` (e.g. `CARGO_INCREMENTAL=0 cargo ...`), and never export
`CARGO_INCREMENTAL=1` for profiling or release/bench builds.

Why (measured on lothlaptop, Ryzen 9 7945HX, Rust 1.94.0, w100477/w100478):

- Enabling incremental compilation (with `SCCACHE_ALLOW_INCREMENTAL=1`, already exported by `ffu-slot`) cut 1-line edit
  rebuild times on non-sim crates by 47%–71%: `ffu-client` dev bin 30.70 s -> 9.50 s (-69.1%), `ffu-client` dev test 75.10 s
  -> 24.31 s (-67.6%), `ffu-ui` dev test 59.03 s -> 31.12 s (-47.3%).
- `ffu-sim` at `opt-level = 3` regressed +12.8% to +15.2% (274.61 s -> 316.39 s) with incremental on, so keeping the three
  sim crates at `incremental = false` avoids that regression, preserves `opt-level = 3` test speed, keeps them cacheable in
  local sccache, and keeps the largest crate out of `target/debug/incremental/`.
- **Disk cleanup:** held slots under `ffuSlotTargetCapGB` (16 GB) keep their live `debug/incremental/` while `planCargoSweep`
  sweeps stale units inside it. Held slots still shed `debug/incremental/` when over the 16 GB cap or on a low-disk pass;
  unheld slots drop idle `debug/incremental/` after the settle time (15 min) on the hourly pass and on `takeSweep` when a slot
  changes hands.

Earlier history (w5499, when all crates including `ffu-sim` were incremental and `debug/incremental` grew to 38 GB on BEAST,
measured 2026-11-24, ffu 7d89d72a, 32 threads, exclusive bench ticket t00008552; `cargo test --workspace --all-features
--locked --no-run` into a fresh target, then two rounds of a one-line edit in `crates/ffu-sim/src/sector.rs`):

| | incremental on | incremental off |
|---|---|---|
| Clean build | 447.6 s (a `du` of mine ran beside it: high) | 366.3 s |
| Target after the clean build | 14,220 MB (5,144 of it `debug/incremental`) | 9,126 MB |
| Edit rebuild 1 / 2 | 99.0 s / 90.5 s | 179.3 s / 150.3 s |
| Target after the two edits | 16,474 MB (7,374 incremental) | 9,150 MB |

The slots in use grew far past that: BEAST slot1 24.1 GB (8.7 GB incremental), slot2 55.0 GB (38.1 GB incremental, 2004
unit folders: each feature set and flag change makes new ones); LothDesktop's four 20.4 to 24.5 GB, 88 GB in all. The price is
an edit rebuild about 60 to 80 s slower. Release builds were never incremental, so `ffu-headless hashcheck` is unchanged: its
release build with `CARGO_INCREMENTAL=0` matched `golden/hashcheck.txt` at 1, 4 and 16 threads (hash b5f686367612b320).

Rejected: one shared `CARGO_TARGET_DIR` for all slots. Cargo 1.94 locks the build folder ("Blocking waiting for file lock on
build directory", measured: a second `cargo check` waited for the first), branches overwrite each other's units, and the
Windows Firewall rules name each slot's own `target/.../ffu-server.exe` (w5442). sccache: each target still keeps its own
copy of every artifact, so it frees no disk; it does not cache incremental crates; and its server is one more process to
leave behind. (sccache is now used for the compile cache nonetheless, w7864: not for disk, for time. Slots run it with their
own server per slot and an idle timeout, so none is left behind; see [The compile cache](#the-compile-cache-w7864).)

## FFU runners' job folders and the integrity label (w5499)

`ffu-runners` carries Windows' Medium integrity label with no-write-up (`icacls F:\ffw\ffu-runners`: `Mandatory
Label\Medium Mandatory Level:(OI)(CI)(NW)`, inherited by `_work`), so a fenced worker at Low integrity gets EPERM on every
file there, job or no job. `ff-leftovers remove` of a runner job folder therefore says the daemon takes it: the daemon runs
at Medium, and its rule `ffu-runner-work` (`server/installLeftovers.ts`) removes a job folder while no job runs, after 15
min untouched on a low pass, else after `runnerWorkDays` (14). A disk that is not low gets no low pass by itself, so `machine_cleanup` asks for one: its
asked pass counts as low (`server/cleanup.ts` `run`) and takes the folder once untouched 15 min, while no job runs. The
dispatcher has it, and since w5929 so does a worker on a disk clean-up request of its own machine (`Agents.workerCleanup`);
`ff-leftovers` says so (`runnerWorkRoute` in `server/installLeftovers.ts`). It renames the folder aside before deleting
(`server/renameAway.ts`), and the rename fails on a file a job holds open, so a running job keeps its folder. It took
LothDesktop's 9.9 GB `_work\ffu` at 2026-11-24 19:34 and 2026-11-25 03:24 UTC (portal clean-up log); a CI job builds it
again.

Since w8507 that holds only below the pool's critical line (`diskCriticalGB`): a low or asked pass above it prunes the
stale units of the runner's cargo targets (rule `ffu-runner-target`, `runnerLowKeepHours`) and keeps the job folder, by
lothsahn's rule of 2026-12-06, "Prune only stale build parts; delete the whole workspace only when critical." `ff-leftovers`
follows the same line since w8691 (`judgeRunnerWorkPath`, `server/cleanupFolders.ts`): `check` and `folders` give an idle
runner's job folder a DELETE row only while free space on its volume, read at that moment, is below the critical line the
daemon writes into the clean-up facts (`CleanupFacts.criticalFreeGB`). Above the line, or where the line or the free space
is unknown (a daemon from before w8691, a machine with no pool), the row is KEEP and names the prune. Before w8691 the row
was DELETE after 15 min idle whatever the disk, so a clean-up worker on Linux or macOS could wipe a warm workspace: on
LothDesktop the next job then paid 115 to 140 s of checkout and a cold build of up to 1815 s (measured in w8507).

## The lease: the daemon takes and releases (w5616, daemon.json `ffuSlotLease`)

lothsahn, 2026-12-02 (r406): "Lease one ffu slot to an FFU worker when it starts, writable by that worker only." The
per-slot fence (docs/worker-fence.md) closes `ffu-sandboxes` to workers; a worker may then write only the slot it holds.
That needs, in stages, each off by default (`ffuSlotLease`, machine_update `ffu_slot_lease`, install `--ffu-slot-lease` /
`-FfuSlotLease`):

**Stage 1 is the machine standard since w8630** (lothsahn on w8507, 2026-12-06: "Yes, turn on the fixed cargo home per
slot."): `ffuSlotLease` is in the installer's heal (`HEAL` in `shared/machineStandard.ts`, docs/machine-config.md "The
heal"), so every install and daemon update raises it from unset or `off` to `on`, on every OS, and the daemon's restart at
the end of that update puts it in effect. The way back is the switch's own flag: `machine_update ffu_slot_lease: off` or
an update's `--ffu-slot-lease off` (install.sh `--update`) / `-FfuSlotLease off` (install.ps1 `-Update`), which the heal
then remembers (`machineStandardKeep`) and leaves; `--ffu-slot-lease on` gives it back to the heal. The costs: each slot's
cargo home is a real copy of the machine's (`seedCargoHome`: registry index and cache, git db; about 1.1 GB of registry)
plus its own unpacked sources, per slot. sccache across slots was once a cost too ("What was measured" below: a registry
crate's path differs per slot), but since w8433 a take remaps the slot's cargo home to `/cargo` on every OS
(`cargoHomeRemap` in `machine/compileCache.ts`, 423 of 427 hits measured), so the entries still hit unless a cargo home
path holds whitespace (not remapped). The target a slot keeps across holders is the larger win (with the lease off, each of LothDesktop's 3 takes in `take-sweep.log` on 2026-12-06 said "cargo home
changed", with 296 to 526 of 1926 to 2255 units stale).

1. **The daemon takes, releases and sweeps** (this stage). With `ffuSlotLease` "on", the daemon puts `FF_FFU_SLOT_LEASE=on`
   in a sandbox agent's environment, and `ffu-slot take`, `release` and `sweep` ask the daemon (`ffu/slot`,
   `machine/daemonRpc.ts`; `ffuSlotBrokered` in `machine/ffuSlots.ts`). The daemon checks the body (`brokeredSlotArgs`: only
   those three, branch and base names, `slot<N>`, a wait of 0 to 240 min) and runs `ffu-slot` itself for the session the
   call's token names, never one the worker says (`ffuSlotRpcHandler` and `runFfuSlotBrokered`, as its own process like the daemon's
   sweep, `FF_FFU_SLOT_LEASE=run`, and no rpc token, Medium mark or pinned Rust of its own). The daemon waits for the
   worker (review w7766 2): a `take --wait N` is one-try runs (`brokeredTake`), one every 30 s for up to N min as
   `takeSlotWaiting` looks, each its own `ffu-slot` process marked as the daemon's writes only while it runs, so no write
   of the daemon's is skipped by the warn watch for a whole wait of up to 4 h. A look keeps the session's place in line
   (a waiter is active for 3 min). The cost: one node process per waiter every 30 s while no slot is free. A lock another
   run holds answers exit 5 under `FF_FFU_SLOT_LEASE=run` (`FFU_BROKER_LOCK_BUSY`), so the daemon looks again; the
   worker sees 3 as before, for a take, a release and a sweep alike (the handler maps it: review w7786 2; 5 is otherwise
   ffu-slot's "outside the worker fences"). What a look between the first and the last says besides its refusal (a
   rescue notice, which `tellRescues` then marks told) reaches the worker, each line once (review w7786 3). When the worker that asked hangs up (the rpc server aborts the handler's signal when the
   answer's connection closes unfinished), the wait stops at the next look, and a slot that the run in flight took is
   released again (`release --slot` that slot alone, and only when the session did not hold it before the look, since
   `take` answers a slot already held on that branch: review w7786 1), so a dropped `take --wait` takes no slot behind it.
   A release that is refused (a slot a sweep freed comes back with uncommitted changes) leaves the slot the worker's:
   the answer is 0 with that slot, seeded, and says so, never "given back" (review w7796 1). A run is never killed inside the lock for a
   hang-up (review w7747 A, w7766 1). Each run stops at `FFU_BROKER_SLACK_MS` (45 min), killed with all it started:
   on a Mac or Linux it leads its own process group (`detached`, which `execFileOffThread` starts with spawn, since
   execFile drops that option) and the group is killed, on Windows `taskkill /T`, so a git it runs is no orphan (review
   w7766 1). A run that ends 0 just as its limit fires keeps its answer (review w7786 6). `detached` also starts a
   session of its own, so on a Mac a daemon restart (launchd ends the job's process group) leaves a run in flight going,
   and the daemon's timer died with it: the run therefore carries its own limit, `FF_FFU_SLOT_RUN_LIMIT_MS`
   (`FFU_RUN_LIMIT_VAR`, a minute past the daemon's, `FFU_RUN_LIMIT_MARGIN_MS`), and its entry arms a `/bin/sh`
   watchdog in its own process group (`armRunWatchdog`) that kills the group at that limit (review w7796 2), with `kill -KILL "-<pgid>"` (dash,
   Linux's sh, refuses it with `--`). A run that ends sends the watchdog TERM, whose trap ends its own `sleep`, so none
   lives on to the limit (review w7801 1). A timer in
   the run could not do it, since `ffuSlotMain` is synchronous. Windows arms none (the run is not detached there). Such a
   run is still unmarked as the daemon's for the warn watch: one look, at most `LOCK_WAIT_MS` plus its work, and the lease
   is off. So the shared clone
   (`repo`), `slots.json`, `.lock`, `.lock-line` and `hooks` are written by the daemon only. The worker prints what the run
   said and, for a take, writes the same `eval` lines with its own pinned Rust. `where` and `list` write nothing and still
   run in the worker. The call waits through `take --wait` (over node:http, `rpcCallLong`: fetch drops an answer after
   300 s). A daemon that cannot be reached, or answers 409 (the lease is off there) or 404 (an older daemon), leaves the
   command to the worker, said once (that run is the old one, `lease: false`, with the machine's CARGO_HOME: review w7747
   C); a refusal (400, 403) or an answer that did not come or could not be read (`RpcTimedOut`, a body that is not JSON
   included: review w7747 D) is not run again
   in the worker, and says to look with `ffu-slot where` first. Where `ffu-sandboxes` is closed to workers (`ffuSlotsLock` `on`,
   w11592, [worker-fence.md](worker-fence.md)), the worker cannot do it itself: the command asks the daemon again for up to
   5 minutes, then ends with exit 3 and nothing changed, to be run again later. The fence is still warn-only, so nothing a worker could do
   before is refused yet.
   **Each slot has its own CARGO_HOME**, `slot<N>/cargo` (`slotLeaseCargoHome`), which `take` exports and
   `slots.json` records; `where` exports the home the slot recorded (`whereCargoHome`), so a slot taken by a local
   fallback keeps the machine's. After a take the daemon seeds it from the machine's (`seedCargoHome`: registry index and cache,
   git db, config), so the first build downloads nothing. Cargo's fingerprint holds each crate's source path (review
   w7445), so a slot's target no longer rebuilds its dependencies when a worker from another sandbox takes it, and no
   holder writes a cargo home another slot builds with. The same-home preference (below) is off under the lease. The
   slot-fence warn watch skips each `slot<N>` under the lease (`slotOwnedTop`); writes to `repo`, `slots.json` (and its
   `.tmp`), the lock or `hooks` (the native hooks' `.build-*` folders are inside it) outside the daemon's run are still
   logged (`FFU_SLOT_RPC_OWNED`).
   The daemon's automatic sweep is marked with the same list (`ffuSlotOwnedPaths`, w5616), and an event that arrives after
   the run is dated by its entry (docs/worker-fence.md, "Late events").
   Before the fence closes (stage 3), `seedCargoHome` must refuse a link in its target or `.seed`, and the lease must
   require the checkout pin's enforce mode (review w7747 F, a note for later; not done in stage 1).
   One thing to watch on the first machine: the daemon's run fetches the private ffu repo with the daemon's git
   credentials, as its rescues' pushes already do.
2. **Each slot its own clone** (built, w5616): a commit in a worktree wrote the shared bare repo's objects and refs, so
   each slot's checkout is now a clone of its own (`machine/ffuSlots.ts` `makeSlotClone`) that borrows the shared objects
   through `objects/info/alternates`; a worker's git there writes only the slot's own `.git`. What the take does:
   - A new slot is built and checked out in `ffu/.git.new` and moved into place last, so a `.git` folder is always a whole
     clone with its files out. A make cut off before that rename leaves a `.git.new` with no `worktree-pointer`, which the
     next take removes and makes again (`dropHalfMade`; review of #2066, F1 and F2: `git init` writes HEAD at once, and
     `finishConversion` had moved such a half-made folder into place).
   - A slot made before (a worktree) is converted in place at its next reset, after the dirty check
     (`convertSlotWorktree`): HEAD, index and branch come along, the `.git` pointer file goes, the clone's folder moves in,
     and its record under `repo/worktrees` goes last. A cut between the last two is finished at the next take (`slotRepo.ts`
     `finishConversion`, shared with the game repo's slot repos, w5614); a pointer file left beside a `.git` folder
     (`.git.worktree`, from a run before) is removed before any look at the checkout's changes (`dropLeftoverPointer`), so
     no rescue takes it for work. The branch's commits origin lacks are copied into the clone's own objects (a bundle of
     `<branch> --not --remotes=origin`), so a shared clone made again loses none of them (review of #2066, F4). Its pack
     is marked kept (`.keep`): the slot's gc repacks `--local`, leaving out what an alternate holds, and would drop the
     copy again (review of #2135, R2).
   - Each take copies origin's refs from the shared clone into the slot (`fetch --prune` of `refs/remotes/origin/*`, no
     objects move) and sets the slot's `core.hooksPath` and `core.autocrlf=input` again. A take for a new holder writes the
     slot's whole config again as a fresh clone's, keeping only each branch's upstream on origin (`resetSlotConfig`; review
     of #2066, F7: a key the last holder set, such as `core.alternateRefsCommand`, would run in the next holder's own git).
   - A branch the slot lacks but the shared clone holds (a worktree holder's, from before) is fetched into the slot, and the
     shared clone's copy then moves to `refs/ffu-slot-legacy/<branch>` (`retireLegacyBranch`, also at a conversion), so a
     later slot follows origin's instead of taking in a stale copy (review of #2066, F6). A rescue branch stays, and so does
     one a worktree still has checked out. A branch another slot is on is fetched from that slot's checkout, once the pin
     finds that checkout as FF Factory made it (review of #2066, F3), and checked out detached at its tip.
   - A rescue (w5885) makes its branch in the slot and fetches it into the shared clone, where it is pushed from as
     before; the holder's branch goes back to origin's in the slot and, if it still has one, in the shared clone.
   - The shared clone keeps every object a slot borrows: `ensureRepo` sets `gc.pruneExpire=never` on it at every take,
     before its fetch (gc then repacks unreachable objects instead of pruning them). Forced, since workers write that
     config (w6099). Deleting the shared clone still loses what only it holds: a commit a slot borrowed and origin no
     longer has (a force-pushed branch), and a worktree's detached commits from before. Its unpushed work is under
     `refs/ffu-slot-legacy/` too, which `git log --branches --not --remotes` and the rescues' checks (`refs/heads`
     only) do not show: look there as well before removing it (review of #2135, R3).
   - A take for a new holder keeps an upstream only for a plain branch name (`slotBranchName`: nothing a config
     subsection needs quoted), and `configText` writes a subsection with only `\` and `"` escaped and leaves out a key
     with a newline or NUL (review of #2135, R1: a crafted subsection had closed its quote early and written
     `[core] fsmonitor` into the next holder's config). The new config goes through a fresh random temp file
     (`writeFresh`), never through a link at a fixed name (R4).
   - The checkout pin (`server/checkoutPin.ts`) accepts the slot's alternates only into `repo/objects`
     (`slotStores`), and the move rescue passes the same (`RescueTarget.stores`).
   The take itself still writes the shared clone (its fetch from origin, a rescue's branch); a worker's git in its slot no
   longer does, which is what lets stage 3 leave `repo` out of a worker's write set.
3. **The lease at worker start** (w5616 stage 3, `ffuSlotLease` "start"): the daemon takes a slot for an FFU worker when it
   starts it, and the slot it holds is in that worker's write set from its next turn (Seatbelt and Landlock are fixed at spawn).
   - "start" is "on" plus this take (`ffuLeaseOn` in `machine/ffuSlots.ts`; every check of the lease reads it, so the
     `ffu/slot` call, `FF_FFU_SLOT_LEASE` and the slot-fence watch all run as under "on"). It is set by hand, LothDesktop first
     (lothsahn: "Prototype worker changes in LothDesktop for now."): `machine_update ffu_slot_lease: start`, install.sh
     `--ffu-slot-lease start`, install.ps1 `-FfuSlotLease start`. The heal leaves it (it raises only unset and `off`); the
     dashboard shows it off the standard ("on") until it becomes the standard.
   - The portal marks an ffu request's worker (`isCargoRepo` on the request's repo) with `ffuWorker` in its launch spec
     (`server/agents.ts` machineSandboxSpec), until the worker's first turn has ended (w10337): one resumed later, for its CI,
     a merge, a report or a new token, gets no slot by itself and takes one when it builds. The daemon's `send`, for an agent not yet running, after its admission and
     before its first message, runs `ffuLeaseAtStart` (`machine/daemon.ts`; the gate is `wantsLeaseAtStart`): a take through the
     same `ffu/slot` handler a worker's own take asks, so it is seeded and logged alike. It asks for the branch this worker
     last had a slot on (`lastBranchOf`: the newest free slot whose `lastHolder` it is), so a worker started again gets its
     warm slot back on that branch (review w9084 L4); a new worker's take has no branch. A session that holds a slot already (a resumed
     worker) takes none. It waits at most `LEASE_AT_START_BOUND_MS` (2 min); a slower take goes on and is logged when it
     ends. A refusal never stops the start. The agent's first message says which slot it got, or that none was free.
   - A start refused after the take (the agent limit, admission, or attachments that could not be fetched) gives the slot back
     (`startLease`, `ffuReleaseLeased`: `release --slot` through the same handler), whether the take ended before the refusal or
     after it (review w9084 L2).
   - A new worker's slot is taken on no branch. The worker's first `ffu-slot take --branch <b>` switches that slot (when it holds no
     work: `checkoutWork`) instead of leasing a second one beside it (`takeLocked`, the `mine` pick).
   - `slotWriteSet` takes the held slots (`ffuSlots`: each `<root>/ffu-sandboxes/<slot>`). Passing them from slots.json, and
     restaging a session's host when it takes or gives one back (`HostedSession.restageIfOther` compares only the lock env
     today), come with the fence that enforces the set (docs/worker-fence.md "Per-slot fence").

## Cargo's home on the worker fence

A fenced worker on Windows cannot write the user's `~/.cargo` (on C:): a `cargo fetch` of a crate not yet downloaded
there failed with "Access is denied (os error 5)" (BEAST, 2026-11-24). Building with the crates already fetched works.
The runners use `<install>/ffu-runners/cargo`.

## Measurements behind it (BEAST, 2026-11-09, ffu 9e10964, 32 cores, a shared bench ticket)

Every number in this table was measured once, on a machine where other work was also running (the CPU load column is
the load before each leg). Treat them as one sample.

| Leg | Time | Disk | Load before |
|---|---|---|---|
| `cargo fetch` into an empty CARGO_HOME | 22.3 s | registry 1.1 GB | 11% |
| cold target, warm registry (`cargo test --workspace --all-features --no-run`) | 221.1 s | target 6.8 GB | 22% |
| warm, nothing changed | 0.6 s | | 70% |
| warm, one edit in ffu-sim | 60.2 s | | 10% |
| warm, switch to 5 commits back | 92.5 s | | 23% |
| warm, switch to two days back (273 files differ) | 321.2 s | | 80% |
| warm, back to head | 44.4 s | target 21.4 GB after the three switches | 65% |
| tests: ffu-sim / the whole workspace (run, warm) | 2.2 s / 779.4 s | | 59% / 50% |
| release ffu-headless cold / warm (on the warm debug target) | 26.8 s / 0.2 s | 21.9 GB | 58% / 33% |
| one target shared by two checkouts: old branch, then head again | 40.0 s, 4.1 s | | |
| both at once, each after an edit | 45.8 s and 74.1 s | | 30% |
| sccache (v0.19.0, `CARGO_INCREMENTAL=0`): fill, then a cold target with the warm cache, then a two-day-old branch | 258.7 s, 215.2 s, 247.0 s | sccache 0.9 GB, target 4.1 GB | |

What the design takes from them:

- **A warm slot saves minutes per worker.** A warm target needs 0.6 to 92 s for a build near main, against 221 s cold.
  The wait grows with how far the slot's last build was from yours, which is why `take` prefers a slot last used on your
  branch.
- **sccache was out, in 2026-11 (history; reversed by w7864, see [The compile cache](#the-compile-cache-w7864)).** With
  v0.19.0 it got 0 Rust cache hits in all three runs, including the identical source in a new target. Only the C/C++
  build-script compiles hit (74 of 416). A cold target with the warm cache took 215 s, against 221 s without it. The
  later measurement with v0.20.1 (it fixed the hashing of `CARGO_TARGET_DIR` that v0.19 did) found hits: see below.
- **One target per slot, not one shared target.** A shared target worked: the two concurrent builds finished, and
  switching between its branches was cheap (40 s and 4 s). But one target serving several branches grew to 21.4 GB after
  three switches. The cap would then trim it constantly, and every build on it waits behind cargo's lock. The lock
  count in the table is 0 only because the builds ran with `--quiet`, which hides cargo's "Blocking waiting for file
  lock" message, so it does not show whether the builds waited.
- **The cap is 16 GB.** That is about 2.4 × a fresh target (6.8 GB), so roughly two branches stay warm. On Linux a
  whole test build is 9.3 GB once ffu #3166 drops `split-debuginfo` (w10522; 7.7 before, w6298's figures of 2026-11-27): one
  build fits, two do not, so the sweep narrows to the newest. That change gives every unit a new hash. The old ones, `.dwo`
  files included, go by the rule above once each test binary has been built again; until then a slot holds both (about 17 GB). With the default
  of 4 slots the worst case is 64 GB; a computer with less room gets a lower count (w10899, above).

The Mac leg (the same script, `measure-portable.sh`) was handed up as its own request. On w3747 (ffu CI on FFBox),
lothsahn asked for ffu caches "just like the unity linux builds, saving them in the same folder (but possibly with
different names)". The names here (`ffu-sandboxes/`, rule `ffu-slot-target`) are for workers' machines only and do not
collide with that cache.

## The compile cache (w7864)

lothsahn, 2026-12-03: "Only CI builds of merged main may write; everything else only reads." Then, 2026-12-04, for the local
level (w8290): "Accept the risk, let every build write to it." So every ffu build writes the machine's disk level, the slots and
every CI job alike, and only a push to main writes the LAN cache server. The accepted risk: a build that was tampered with can
leave an entry that a later build on the same machine, a main build's included, reuses. The ffu CI builds on the
workers' machines are cold in a fresh target (417 s measured on BEAST); with a warm sccache v0.20.1 cache the same build took
273 to 306 s, and the cache holds about 620 MB per commit. So the machines now carry sccache and a local cache folder, and a
cache server on the home LAN (the FFBox `ffcompilecache`, built in the ffbox repo) fills the second level when it is
reachable. Workers off that LAN build as they did before.

- **The program.** `worker.ts tools` (the install, the update and every tools rollout) places sccache 0.20.1 at
  `<root>/tools/sccache-0.20.1/` (`server/agentSccache.ts`, pin and SHA-256 per OS and architecture in
  `server/sccachePin.ts`), the way it places the uv and gh. On Windows it is Medium (a Low worker can read and run it and
  cannot replace it: `MEDIUM_TOOLS`), whatever `sharedLock` says. **On macOS and Linux only the shared lock keeps a worker
  from replacing it** (`SHARED_LOCK_TOOLS`), and only while `sharedLock` is in effect `on`: with it off (the default), `warn`,
  or an `on` the daemon holds to warn at its start (the "Known limit" below), a fenced worker can replace the folder and its
  stamp. The installed copy is never run by the installer, and a stamp over the whole folder (`tools/sccache-0.20.1.json`)
  says it is the pinned one. A failed install says `WARNING: sccache: ...` and blocks nothing: the machine builds
  without the cache.
  **The archive is unpacked and run only in the daemon's folder** (w8105): it goes to `<appDir>/tools/sccache-0.20.1/` (the
  daemon's folder, `<root>/daemon`, which no fenced worker writes), staged inside `<appDir>/tools`, run once with `--version`
  there, renamed into place and stamped `{version, archive, exe}` (the exe's SHA-256). `<root>/tools/sccache-0.20.1` is then a
  plain copy of that one (regular files only, each copied with `COPYFILE_EXCL`, chmod through an `O_NOFOLLOW` descriptor checked
  with `fstat`), never untarred or run there; a swapped or restamped `tools/` copy is copied over again at the next run. Every
  delete in this flow is checked to be absolute and inside its `tools` folder first.
- **The local level** is `<root>/cache/sccache`, one folder for each instance's worker root (BEAST runs three, so three folders, each written and read by that instance's runners and slots; they share ports, not entries), always under the root (never C:). **Every
  ffu build writes it** since w8290: the CI runners' jobs (ci-actions' `rust-cache` action, READ_WRITE for every job; a push to
  main still fills a private folder first, uploads it and copies it in) and the slots' sccache servers (READ_WRITE, capped at
  daemon.json's `gb`). **Who deletes in it.** A slot's server evicts to the cap; it runs inside its holder's fence, so it
  can delete only what that worker could. A runner's server (in a write fence on macOS and Linux since w8297, below; in none on Windows) never evicts there (its cap is
  1000000G): sccache deletes by the paths it indexed, and a link a worker swapped in after the index was made would have it
  delete outside the folder (review w8290, read from the sccache 0.20.1 source: lru_disk_cache removes by the indexed path). The job's stop step holds the folder to `gb` instead (ci-actions `rust-cache.sh`
  trim_files): from inside the folder, it lists only sccache's entry layout (`<k0>/<k1>/<64-hex key>` and `preprocessor/<k0>/<k1>/<key>`) with a `find` that
  follows no link, and deletes each file from inside its own folder, so neither a link in the folder nor a name with a
  newline in it takes a delete outside (checks, not locks: where a worker can write the folder, one that swaps a link in and
  out while the trim runs can still redirect one, measured 10 in 16,595, as it can sccache's own writes; since w8297 the
  write fence keeps any such redirect in the folder and the job's own folders on macOS and Linux, below); the copy of a main push writes the same way, to a fresh random temp name opened with noclobber
  (which refuses a regular file or a link to one there), then renamed over its key (since w8297: a rename replaces a link there and never follows it). A machine folder that is itself a link is not used. **Under `sharedLock` on the folder is written too** (w8290, lothsahn 2026-12-05: "Fix the caches and just make them
  work"; it was locked like the seeds before, and every slot on BEAST, biscuit and LothDesktop read it only): it is a worker
  child of `cache` (`WORKER_CACHE_CHILDREN`), the daemon makes it before it labels, and on Windows an earlier "on" left it
  and its entries Medium, so it is walked Low once (`lowIntegrity.ts`, links skipped). `take` still tries to make and remove
  an empty folder in it, inside its fence, and a slot that cannot is READ_ONLY with a cap of 1000000G (it says "is not
  writable from this slot"). Why it was locked (review w8290, measured with sccache 0.20.1): an unfenced sccache server,
  a runner's, follows links inside its folder, in READ_ONLY mode too (it rewrites `CACHEDIR.TAG` through a link at that
  name), so a folder a worker can write lets the worker have a runner overwrite files outside the fence; the risk
  lothsahn accepted (2026-12-04, "Accept the risk, let every build write to it"), and an unfenced server may also make
  `<k0>/<k1>` and write entries through a link planted there (a guess).
  **Since w8297 that route is closed on macOS and Linux by fencing the runners, not the workers (Windows below): slots keep writing the folder** (lothsahn's
  w8290 choice stands, under `sharedLock` `on` too since w8290's unlock). On macOS and Linux ci-actions' `rust-cache.sh` starts the runner's sccache server on the machine folder inside a
  write fence of its own: Linux `python3 -I <FF_COMPILE_CACHE_FENCE> --rw /dev --rw /proc --rw <folders> --` (the daemon's
  `machine/ff-landlock.py`, which the daemon names in the runner cache file, `withRunnerFence`), macOS `sandbox-exec` with
  `(allow default)(deny file-write*)` and the same folders. The folders are the machine folder, the job's temp folder,
  its workspace and its target (and `/dev`, `/proc` on Linux, the Darwin temp and cache folders on macOS, and the job's
  TMPDIR, which FF Factory's runners set to a folder of their own): a link
  planted in the cache can lead the server only there, the job's own folders, with sccache's fixed `CACHEDIR.TAG` text or
  an entry (see "Left open" below). The machine folder's physical path is checked (refused if a link
  made it differ from its grandparent's physical path and the two names: neither the folder nor the one that holds it,
  `<root>/cache`, may be a link, since a macOS worker may write `<root>/cache` under `off` or `warn` and a swap there
  would have moved the whole job to a folder of its choosing, measured on Linux with an atomic swap, review w8297 round 3)
  and is then the fence's exact folder, never resolved again. On Linux it is granted with `--rw-nofollow`, which refuses
  a link only at the last part of the path (each start of the server, the sweep, the copy and the trim runs the fence
  again): a link at `<root>/cache` itself it does not see, and what keeps that swap out there is that a worker may not
  rename `<root>/cache` (EACCES, measured by the review w8297 round 4), not the fence; the test's leg that swaps it passes
  on Linux by its timing (the reviewer, holding each swap 2 ms, saw 1 of 150 runs moved with no such permission check),
  so it does not prove the fence there. On macOS Seatbelt checks the path a write resolves to, so a link swapped in for
  the folder or the one above it leads where the profile does not reach (from how Seatbelt checks, not measured with a
  race on macOS). A fence must also refuse
  a write in the folder that holds the machine folder before it is used (review w8297 B1: a fence built around where a
  swapped link led would have granted the home folder). Before the server starts, and before the breaker starts it
  again, a sweep in the narrow fence (the folder and a new empty folder of the fence's own in the job's temp folder, for
  its count file) removes every file with a second name (a hard link made before the worker fences refused them), every
  symbolic link, FIFO or other non-file, by `find -delete` (each by its name in the folder find holds open, never by its
  path again: review w8297 N1 had `-exec rm` follow a folder swapped meanwhile into the job's temp folder), and writes
  `CACHEDIR.TAG` (and `preprocessor/CACHEDIR.TAG`) with sccache's own bytes, through a new temp file renamed over the name
  (a rename replaces a link there, never follows it: review w8297 N2), so the server, which rewrites it only when they
  differ (lazily, at its first lookup), leaves it; on macOS the server's profile also denies writes to those two files. A system the script does not know gets no fence and
  so no machine folder. Landlock's rules hold on the folder itself, not the path, so a link swapped in while the server
  runs is refused too. The server's fence also grants the job's workspace and an absolute `CARGO_TARGET_DIR` set before
  the start step: a target folder named only in `.cargo/config.toml` (no ffu workflow does) or set by a later step,
  outside those, is not writable to the fenced compilers, and the build fails rather than writes outside. Where no fence can be made the job does not use the machine folder (fails closed, its own
  folder only). The job's own `SCCACHE_DIR` is its own folder, so a server a client starts by itself never gets the
  machine folder. The stop step's copy and trim run in a fence that writes only the machine folder and a new empty folder
  of its own, and only on the physical path the start step handed on: if the folder or one above it now resolves anywhere
  else, they leave it as it is (review w8297 S6). The start step makes a missing folder inside a fence that may write only the
  folder that holds it, by the same checked physical path, so a link swapped in meanwhile leads the mkdir nowhere. A
  sweep that does not finish in its time limit, finds the folder at another physical path or leaves such an entry behind
  fails, and the folder is then unused: at the start the job keeps its own folder, and when the breaker starts the server
  again it starts on the job's own folder instead (review w8297 round 4 S3, S4). Measured with the reviewer's atomic swap
  (renameat2) of `<root>/cache` for a link racing 200 start steps, the folder there existing and not: 0 moved, 0 made
  there (`test-rust-cache-planted.sh` has the same leg).
  **Windows has no fence, and the link route stays open there as part of the wider route lothsahn accepted in w8219** (their words of 2026-12-04 and on w8290, recorded on w8297 on 2026-12-05; no request for a Windows runner fence is open) (measured on LothDesktop
  and in CI on GitHub's Windows runner, `server/w8297LinkFence.test.ts`, w8297): a Low-integrity worker cannot make a junction or mount point to a folder it cannot write, nor a hard link to a
  file it cannot write (both refused by the integrity label), nor a symbolic link at all, even one to a file in its
  own folder (its token holds no SeCreateSymbolicLinkPrivilege, and Developer Mode's unprivileged route is not open to
  it: measured in CI on GitHub's Windows runner with Developer Mode on, the test's diagnostic line). But it can move one that a
  Medium process made in a Low folder of its own into the cache folder: measured in CI (review w8297 round 5 B1, the
  test's diagnostic line), both a junction to a Medium folder, which takes its folder's Low label, and a hard link to a
  Medium file, whose own Medium label does not stop the rename (the folder that holds it grants that). The daemon makes
  such a junction in each slot home when `slotClaudeHome` is `warn` or `on` (`claudeHome.ts`, to the shared transcripts);
  moved in, the runner's unfenced server would write entries through it. That route is not closed on Windows: the
  runner's sccache port, which a Low worker can reach (w8219), already lets it have that Medium server run a compiler
  path it names, a wider route than any link, which lothsahn accepted there, and which covers this one (their words of 2026-12-04 and on w8290, recorded on w8297 on 2026-12-05; "Do neither. Close this as an accepted risk
  and enable the cache on windows", w8219). Closing the link route alone would buy nothing while that one is open;
  closing both means a fence for the Windows runners, for which no request is open (w8365 did not add one; it removed the daemon's own Medium hard links in worker folders, below). **Hard links on macOS and
  Linux:** a hard link is the file itself, which a path fence cannot tell from one inside it, so the worker fence refuses
  to make one to a file it cannot write: Landlock refuses a link across folders that are not both granted (every ABI);
  macOS Seatbelt checks `file-link` on the source, which `(allow default)` allowed, so since w8297 the worker profile
  denies it and gives it back only where it allows writes (`LINK_RULES`, docs/worker-fence.md). That is defence in depth:
  on GitHub's macOS runner the hard link was refused under the profile as it was before w8297 too (measured, ci-actions
  `test-rust-cache-planted.sh`), so whether an older profile ever let one through is not shown. The sweep is for links
  workers can no longer reach, not for one a worker still holds: a hard link a worker made before the fences refused
  it, kept in its own folder and renamed over `CACHEDIR.TAG` after the sweep, leads the fenced server's tag write to that
  file (review w8297 round 4 B1), but that file is one the worker can already write through its own name for the link,
  so it gains nothing (Linux, measured by the reviewer). Whether such links exist across the worker folders is w8365's audit, "Hard links across worker folders" below. Proven on Linux and macOS by
  ci-actions' `test-rust-cache-planted.sh` (a link at `CACHEDIR.TAG`, at the entry folders, and a racing swap, against a
  control with an unfenced server that does write outside, and the machine folder itself swapped for a link to the home
  folder, after the start step and racing the builds and stop steps, the two legs that race them checking that a job's server or copy was on the folder (the push copies landed under the entry-folder race on Linux only, so the copy is barely raced), and racing into the job's temp folder against the sweep)
  and `server/w8297LinkFence.test.ts` (its live macOS `LINK_RULES` leg runs on GitHub's macOS runner in `worker-update.yml`, which fails if it was skipped). On Windows that test asserts the refusals (a Low junction, hard link or symbolic link out of the cache) and
  only reports the move route as a diagnostic line (MOVED in CI), since that route stays open within the risk lothsahn accepted, above. **Left open:** a runner's job runs its own code unfenced, as before (a pull request's, a tag's, a manual,
  culprit or repeat run's: every job's but a push to main's is code not yet merged).
  And any job's server may write the job's own folders (its temp folders, workspace and target): a link a
  worker re-plants in the machine folder after the sweep (at `CACHEDIR.TAG` or an entry folder), or a swap of the folder
  itself while the server runs, can lead that server's tag or entry writes into them, and its deletes of `.sccachetmp*` files at its start (review
  w8297 N3, round 4 N2). Beyond the job's
  folders that fence grants only what workers may already write (`/dev` and `/proc` on Linux, the user's Darwin temp and
  cache folders on macOS), and the writes are sccache's own: the fixed tag text, which can truncate a file there to it (a
  denial of service, also of a workspace or target a later main push on the same runner reuses), or an entry; the job's
  own unfenced code could write all of it already; on macOS the deny on `CACHEDIR.TAG` names the
  path, and Seatbelt checks the resolved one, so it narrows nothing against a link there. So the fence keeps the machine
  folder from leading a runner outside the job, not a job from being changed by a worker.
  `worker.ts tools` makes it.
  **Several writers on one folder.** sccache 0.20.1's disk level expects one server per folder (upstream #407: sharing one
  disk cache across servers is "not a supported use case"). Each server indexes the folder at its first compile (measured:
  not at `--start-server`), and a slot's server evicts against its own index (a runner's never evicts, above), so: a read of an entry another server evicted is a miss
  ("Cache read error"), and the build compiles that crate; the folder can pass the cap while several servers run (slot
  servers each evict to their own index; a runner's never evicts, so while jobs run the folder grows by what they write), and the next job's stop step or a slot server's eviction trims it back. Entries are written to a temp file and renamed,
  so a half-written entry is never read. In eviction sccache panics on a delete that fails other than "not found" (a file
  held open on Windows): `SCCACHE_IGNORE_SERVER_IO_ERROR=1` (slots and CI alike) lets the build go on without the server.
  A server that starts deletes every `.sccachetmp*` file in the folder, so a main push's copy running then loses those
  entries (counted failed); a READ_ONLY server's hits do not refresh an entry's time, so entries only locked slots hit are
  evicted first. A slot's server is reused only in the mode `take` would start it with now (READ_WRITE or READ_ONLY).
  Measured on m5 (w8290): three servers on one folder at a 20 MB cap, a dozen rounds each: 0 failed compiles, 0 panics, 26
  read errors (misses), the folder at most 2.6 times the cap.
  **Its trust level is the machine's user, not merged main** (w8107): the folder and a slot's reads and writes of it are one
  same-machine trust level, and since w8290 every build writes it by design. A pull request job's code (its `build.rs`, proc-macros and tests) runs on the runner as the same
  OS user, unfenced, so it can write files into `cache/sccache` directly, whatever sccache's own mode is, and a slot then
  reads an entry such a job planted as a hit; so can a fenced worker on any OS while `sharedLock` is not in effect `on`
  (on Windows the folder is Low again then). The LAN cache server takes only a push-to-main job's uploads (the ci-actions
  `rust-cache` action), but what such a job uploads is only as trustworthy as the machine's user: a same-user process,
  a pull request job's code included, can plant entries in that job's own folder while it runs (it writes
  `cache/sccache` directly; the loopback and program limits below are further routes for fenced workers). So "only merged main writes" holds for the LAN cache server, for which jobs upload, not against same-user code on the machine.
- **The setting** is daemon.json `compileCache` (machine.json's `daemon` section, [machine-config.md](machine-config.md)):
  `{ "url": "http://<lan address>:<port>", "gb": 10, "off": false, "cargoEnv": { "CARGO_PROFILE_DEV_DEBUG": "line-tables-only",
  "CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS": "-C link-arg=-Wl,--compress-debug-sections=zlib" } }` (`cargoEnv` here is
  the default, both keys of `COMPILE_CACHE_CI_CARGO_ENV`, the same on every OS and architecture).
  `url` is the LAN cache server, absent for none, and is
  never built in. `gb` is the folder's cap, default 10: a slot's server evicts to it, and a runner's job trims to it at its stop
  (above). `cargoEnv` is the CARGO_* the slots export besides their own (the next paragraph; the default is CI's check job's, the same on every
  platform, `ciCargoEnv` in `machine/compileCache.ts`). `off: true` turns the cache off and clears what the runners were given. The same on every OS. The daemon reads
  daemon.json live (once a minute) and logs a value it cannot use, once.
- **Server ports** (`machine/compileCachePorts.ts`). Every runner and every slot has its own sccache server, so its own port,
  and a computer can run several FF Factory instances (BEAST runs three) that share one port space. A port is given once,
  the lowest free one of 4300 to 4999 except 4369 (Erlang's epmd, which RabbitMQ or CouchDB on the machine may run), and written in a registry file inside the worker install, never in the account's home
  (that is C: on Windows): `<outermost worker root>/cache/sccache-ports/ports.json`, under a lock file (`ports.json.lock`) beside it, in a folder of its own that the shared lock covers (`SHARED_LOCK_CACHE_DIRS`; `cache/sccache` itself is written by the slots since w8290): a fenced worker can write a file directly in `cache` on macOS (Seatbelt denies the locked paths and no literal for `cache`) and on Linux (Landlock opens the children of `cache` that are not locked), so it could write a port into the registry or take its lock. It is not inside `cache/sccache`, which sccache reads as its disk cache and where a file it never reads is the first it evicts. The outermost root is found
  by walking up from the instance's worker root while the parent, or past an instance's container folder the grandparent,
  is itself a worker root (a `root.json` or a `daemon` folder, as `machine/runnerOwner.ts` recognises instances); BEAST's
  `F:\ffw`, `F:\ffw\ben-factory\worker` and `F:\ffw\math-factory\worker` so share `F:\ffw\cache\sccache-ports\ports.json`, and a
  lone root has its own. The same rule on every OS; `FF_SCCACHE_PORTS_FILE` names another file, **only one inside the worker root** (this instance's or the outermost): any other path is refused (the daemon logs it once and no port is given), since the daemon locks and renames files there. It is never renumbered, so a runner that is stopped keeps its port
  and a runner that comes or goes moves nobody's. The keys are `runner:<the runner's folder>` and
  `slot:<the instance's worker root>:slotN`, so slot N of two instances are two ports. Only daemons write the file; a
  sandboxed worker's slot ports reach `ffu-slot take` in its environment (`FF_SCCACHE_SLOT_PORTS`, `1:4701,2:4702`). A file
  that cannot be read as a registry is put aside (`.bad-<time>`); a full pool, a lock held longer than 3 s (500 ms on the daemon's own path: the registry is synchronous, its wait holds the daemon's event loop, and a live holder has the lock for a read and a rename, so a key not given in that time answers the port last known for it, else none, and the next call asks again) or an unwritable
  folder gives no port, and that runner or slot builds without the cache; a read that fails for a moment (a sharing violation while another daemon renames the file in) answers the port this daemon last read for the key, never none, and a runner with no port to be given keeps the `FF_SCCACHE_PORT` it has (only `off` clears it). Nothing is removed from the file; a runner that is
  deleted keeps its entry (there are 699 ports). **Two installs on one machine that are not nested** (separate worker roots, each its own
  outermost) each get their own registry, from 4300 up, and so the same ports, and `FF_SCCACHE_PORTS_FILE` cannot join them (it is confined to the worker root): their runners and slots can clash on a port. A port some other program already listens on, or another install's server, is not known to the registry: the slot's
  `take` finds that out when the server cannot be started or is not its own (below), and the build runs without the cache. A lock file dated ahead of the clock (more than 5 s) is a dead process's, like one older than 15 s: it is taken over, not waited on for good.
- **The runners** (the machine's CI runners) get the cache from **a file in their work folder**, not from their environment: the
  daemon writes `<work folder>/.ff-compile-cache.env` for each of its runners that serves ffu, and only when the runner's folder and its resolved work folder are both inside the worker root (a runner elsewhere, or an absolute or `..` `workFolder` out of the root, is skipped with one log line and its file is neither written nor removed; `machine/runnerCacheFile.ts`; the work folder is the
  `workFolder` of the runner's own `.runner`, resolved against the runner's folder, `_work` when it names none: inside a job
  that is `dirname(RUNNER_TEMP)`). It holds `KEY=value` lines, only `FF_COMPILE_CACHE_URL` (when `url` is set),
  `FF_COMPILE_CACHE_DIR`, `FF_COMPILE_CACHE_GB`, `FF_SCCACHE` (the program: the daemon's own checked copy `<appDir>/tools/sccache-0.20.1`, never `<root>/tools`', which a fenced worker can swap and restamp on macOS and Linux; no file at all until an update places it, w8117) and `FF_SCCACHE_PORT` (the port of the runner's own
  sccache server, its registry entry), a name with no value left out. The `rust-cache` action in Final-Factory/ci-actions
  (`scripts/rust-cache.sh`) reads it at the start of each job, never sources it, takes those five names only, and sets each one
  only when the job's environment does not already have it, so an explicit environment or an action input wins. The file is
  written through a temp file and a rename in the same folder, **only when its content changes**, once a minute; it is deleted
  when the cache is off or the sccache is not placed (its stamp does not check), so a job never finds a program that is not
  there. **Nothing is restarted for it, and nothing is put in the runner's `.env`, service or plist** (an earlier design did,
  and every variant of it either missed a restart or made a second one): a runner reads the file at the start of each job, so a
  change reaches its next job, and a port the registry could not give yet (its lock was held) appears in the file when it is
  given. A runner that is not configured (no `.runner`) gets no file. A write that fails is logged once for that runner and
  tried again at the next look. **A stale file is removed** (w8107): the daemon remembers, in memory, the files it wrote or
  found as they should be at the last look, and at each look removes a remembered one that no runner wants now: its runner
  left the runner list, stops serving ffu, has no `.runner` any more, or names another work folder (one line each in the
  daemon's log; a removal that fails is said once and tried again at the next look). A look whose runner lister fails
  (throws) removes nothing; but the listers swallow their own failures: macOS and Linux answer an empty list when they cannot
  read their LaunchAgents or units folder and skip a runner they cannot read, and Windows lists the running listeners and
  `<root>/ffu-runners/*` (a folder it cannot read adds none, and a runner outside `ffu-runners` whose listener is down is not
  listed). Then the runner's file is removed and written again at the next look that lists it (its jobs meanwhile build
  without the cache). The same holds when a runner's `.runner` or the install's `root.json` cannot be read for a moment:
  the runner counts as not serving ffu (the ownership answer is kept up to 10 minutes), its file is removed and written again
  once it reads. On Windows a path is compared without case. A file is removed by its path, whatever it holds by then. A file an earlier daemon process wrote, for a runner that left
  before this daemon's first look, is not remembered and stays; so does a file this daemon never wrote (a runner outside the root, above).
- **The slots** get the cache from `ffu-slot take` (and `where`, and the daemon's lease): `take` starts the slot's sccache
  server itself, with the slot's environment, and prints the lines below only when the server on the slot's port is this
  slot's. A `take` stops a server it finds on the port first and starts one (the start has a hard cap of 4 s, then the program
  is killed), except the same holder's own working one: a stamp in the slot's temp folder (`server-holder`) names the session
  that started the running server, and a re-take by that session, which finds the server answering as this slot's, leaves it
  (a re-take in the middle of a build would kill the compiles in flight). `where` never stops one and writes no stamp;
  `release` and a sweep stop it, best effort. It then asks the server `--show-stats --stats-format=json` (2 s): the answer must
  show a live server (`effective_cache_mode` "ReadWrite", or "ReadOnly" from a server started before w8290; the program prints empty stats with exit 0, mode null, when no server
  is there, so the exit status says nothing), the pinned version 0.20.1 and the slot's place. On the local level alone the
  place is `cache_location`, `Local disk: "<SCCACHE_DIR>"`. With the remote level `cache_location` is only
  "Multi-level (2 levels)", which names no folder, so the identity is the server's `basedirs` (the program adds a trailing
  slash to each) against the slot's `SCCACHE_BASEDIRS`, its own checkout, CARGO_HOME and target's folder, on the local level too since w8290. Anything
  else is no server: one on the port with other base dirs (a runner's, which a local process pointed at) is refused; before w8290
  a runner's was told apart by its READ_WRITE mode, which every slot now has too. If the server cannot be had with the remote level, a take
  stops it and tries once more with the local level alone, and says so; only when that fails too is there no cache. The server
  gets its own temp folder, `<root>/ffu-sandboxes/slot<N>/sccache-tmp` (`TMPDIR`, `TMP` and `TEMP` of the server alone, not
  exported to the build): it outlives the session that started it, and the agent's session folder it would inherit is deleted
  when the session ends, so the next holder's builds failed "Failed to create temp dir". A port held by a listener that never
  answers cannot hang a take: every wait has a cap (the probe 6 s, a check of the server 2 s, a stop 3 s, a start 4 s), so a take is
  done within 28 s at the very worst (the probe, then two tries of 2 + 3 + 4 + 2 s, the second only with the remote level) and a `where`, which stops nothing, within 18 s (the probe and two tries of 4 + 2 s); a take with no cache server is 11 s at most. Then it prints no sccache line and one warning on
  stderr, and the build is a plain build. The lines: `RUSTC_WRAPPER`, `SCCACHE_DIR`, `SCCACHE_CACHE_SIZE=<gb>G` (daemon.json's `gb`, 10 by default),
  `SCCACHE_LOCAL_RW_MODE=READ_WRITE` (w8290), `SCCACHE_BASEDIRS` (the slot's checkout, its CARGO_HOME and, since w8324, the slot folder that holds its `target`, so build scripts' OUT_DIR paths strip to `target/...` as in CI, whose target is `<checkout>/target`; joined with `;` on Windows and
  `:` elsewhere), `SCCACHE_BASEDIRS_VERBATIM_ENV_DEPS=CARGO_MANIFEST_DIR,CARGO_MANIFEST_PATH` (w9265: keeps `sccache` from stripping `SCCACHE_BASEDIRS` out of `CARGO_MANIFEST_DIR`/`CARGO_MANIFEST_PATH` when a crate reads them via `env!()`/`option_env!()`, so crates that bake their registry path into compiled output — such as `sdl3-src`, `sdl3-image-src`, `sdl3-mixer-src`, `sdl3-ttf-src`, and `intel_tex_2` — are never shared across different `CARGO_HOME`s or checkouts, while crates that do not read those variables keep the same keys and still hit cross-slot and CI entries; omitted and unset in `ffuCacheShare` mode where `SCCACHE_BASEDIRS` is not set), `SCCACHE_SERVER_PORT` (the slot's registry port), `SCCACHE_IDLE_TIMEOUT=600`, `SCCACHE_ALLOW_INCREMENTAL=1` and
  `SCCACHE_IGNORE_SERVER_IO_ERROR=1` (a server's own I/O error does not fail the build) and `SCCACHE_DIRECT=false` (w8218: no
  preprocessor cache mode for C/C++; sccache 0.20.1 creates `<SCCACHE_DIR>/preprocessor` for it even when READ_ONLY, which a
  Low-fenced worker may not do in the Medium-labelled machine folder on Windows, so every C/C++ compile failed with a cache error.
  The mode changes the C/C++ object key (`cl -E` against `-EP`, measured; gcc and clang without `-P` against with it, from
  sccache's gcc.rs and clang.rs, not measured), so ffu's CI turns it off as well, in the env of ci.yml and repeat.yml (w8432):
  with the runners on it and the slots off, a clean BEAST slot hit 0 of ffu's 74 C/C++ objects (meshopt, ring, zstd-sys; w8324).
  In a test crate of those three crates, writer on and reader off gave 0 of 74, both off 74 of 74 from another checkout, cargo
  home and target (measured on LothDesktop). A clean LothDesktop slot build hit 74 of 74 from the machine folder (measured by
  w8432); that a slot wrote those entries is inferred (slots write since w8290; LothDesktop runs no ffu CI). A slot against a real
  CI job's entries hit 74 of 74 too (measured by w8463, LothDesktop, 2026-12-06 UTC): a repeat.yml job on ffu-lothdesktop-2 (run
  47585262519, CI's env), on a throwaway probe branch whose `build_gate.sh` built into a clean target with its own sccache server
  writing into an empty folder, missed 74 C/C++ (74 `-EP` calls and no `-E` in its debug log); a build of the same commit in
  slot1, into a new empty target, with a READ_ONLY server reading only that folder, hit 74 of 74 C/C++ (stopped once they were
  done). Both ran on one machine, so the same cl.exe and Windows SDK; across two machines it is not measured. Normal CI
  jobs keep their target warm and rarely rebuild the C/C++ crates, so they seldom write these entries.
  The slots stay off because of w8218; change the two together. Rust keys do not read the variable: sccache's rust.rs hashes
  CARGO_* and rustc's env-deps, and the test crate's Rust hits were 19 of 23 either way). A slot
  writes the disk level and never the LAN server's (its conf file's WebDAV level is READ_ONLY; the server then says
  `ReadWrite`, measured). Before w8290 the slot was READ_ONLY with a cap of 1000000G, so that it never tried to evict in a
  folder it could not write; now it evicts to the machine's cap as the runners do. `ALLOW_INCREMENTAL`:
  `take` exports `CARGO_INCREMENTAL=0`, but the slot's docs tell a worker to export 1 for a quick edit loop, and sccache then
  refuses every compile (exit 1, "incremental compilation is prohibited") unless it is allowed; with it a `CARGO_INCREMENTAL=1`
  build succeeds, but **hits need `CARGO_INCREMENTAL=0`** (measured with 0.20.1: `CARGO_INCREMENTAL` is one of the hashed `CARGO_*`, so a registry dependency that CI filled with 0 misses from a slot with 1, 0 hits and 1 miss against 2 hits and 0 misses with 0; the workspace crates are "Non-cacheable: incremental" at 1). A worker that exports 1 for an edit loop gets no hits from the shared cache for that shell. **The remote level**
  follows when `url` is set and two probes, one try each and no retry, pass: `<url>/v1/health` within 1 s, and a GET of
  `<url>/cache/<prefix>/.sccache_check` within 2 s (2xx or 404 is a working store; `<prefix>` is `Final-Factory_ffu`, the
  repository with `/` as `_`, what the runners' `rust-cache.sh` writes under, or the slot would never hit its entries). **The remote level is
  in a conf file, not in the environment**: `take` writes `<root>/ffu-sandboxes/slot<N>/sccache-tmp/sccache.toml` (atomically, only
  when it differs) and prints `SCCACHE_CONF=<that file>`. With the level it holds `[cache.webdav]` (`endpoint = "<url>/cache"`, no
  trailing slash: sccache adds its own; `key_prefix = "Final-Factory_ffu"`, `rw_mode = "READ_ONLY"`, `disable_create_dir = true`)
  and `[cache.multilevel]` (`chain = ["disk", "webdav"]`, `write_error_policy = "ignore"`); without it the file is a comment. The
  disk level and everything else still come from the `SCCACHE_*` lines. Two variables sccache reads only from the environment go
  with the level: `SCCACHE_SKIP_CACHE_CHECK=true` and `SCCACHE_CACHE_READ_TIMEOUT_SECS=2`. They are for a stalled server: sccache 0.20.1 GETs `<prefix>/.sccache_check`
  after every miss, READ_ONLY too and with no timeout, which would hang the build, so its own check is off (the probe stands in,
  once) and a read is given 2 s (every miss pays it once on a server that accepts and never answers: measured, a five-crate
  chain took 25.6 s with 5 s, 0.76 s healthy and 0.22 s with no cache). A server that does not answer leaves the local level alone and `take` says so on stderr. If the local folder is missing or unreadable, the program is
  not there, or the slot has no port, `take` adds none of it (a wrapper that cannot open its cache or reach its server fails
  the build) and prints one warning; in every such case the output is one `unset RUSTC_WRAPPER`
  line naming every `SCCACHE_*` name and the `cargoEnv` names, so a shell that took before keeps no wrapper, port or
  variable of the earlier take; where the compile cache is not configured at all (no sccache placed, no folder, no url) the
  output is empty: a slot with no cache has nothing of an earlier take to clear, and a `take` is not to print a line for a feature a machine does not have. The server ends by itself after 10 idle minutes.
- **CI's CARGO_\* (`cargoEnv`).** sccache 0.20.1 hashes every `CARGO_*` variable of a build into its key (src/compiler/rust.rs:
  all of them except `CARGO_MAKEFLAGS`, `CARGO_REGISTRIES_*`, `CARGO_TARGET_DIR`, `CARGO_BUILD_*` and `CARGO_ENCODED_RUSTFLAGS`;
  values are stripped of the base dirs), so a slot hits CI's entries only when its CARGO_* equal CI's. ffu's `ci.yml` sets
  `CARGO_PROFILE_DEV_DEBUG=line-tables-only` for every job, and
  `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS="-C link-arg=-Wl,--compress-debug-sections=zlib"` per job: on `check` (the
  ffu-gpu runners), on culprit.yml's job, and since ffu #1735 (w8285) on `test` (Windows: BEAST and LothLaptop, which also take
  `check`'s Windows leg) and on the pull-request gate on Windows. The flag only acts on a Linux x86_64 target, but sccache hashes the variable wherever
  it is set: before #1735 a Low slot on BEAST got 0 hits of 502 from the entries `test` had just written there, and 2 of 13
  with the variable unset (w8219, measured). `check-oracle`, `check-release` and the gate on Linux still lack it (FFBox's warm
  workspaces are built without it), so a Linux slot misses their entries. `ci.yml` has no `CARGO_TERM_COLOR` since ffu #1639; ffu's other
  workflows (mainhash, fuzz, rebuild-caches and more) still set it, and sccache **does** hash it, so a slot (which does not
  export it: a worker's terminal is its own) misses what those write. `take` exports `cargoEnv` after the cache lines, **only when the cache is on**, and the default is
  exactly the two above on every platform: `ciCargoEnv()` in `machine/compileCache.ts` (`COMPILE_CACHE_CI_CARGO_ENV`).
  (`compileCache.cargoEnv` in daemon.json replaces it, as a machine whose CI differs must; a name that is not `CARGO_*`, one
  `take` sets itself, `CARGO_HOME`, `CARGO_INCREMENTAL`, `CARGO_TARGET_DIR`, or one sccache does not hash is left out and
  logged once). The daemon gives its agents the setting as `FF_COMPILE_CACHE_CARGO_ENV` (JSON, only with the cache on). The
  rest of the shared set is `CARGO_INCREMENTAL=0` (`take`'s own) and `CARGO_HOME`: the slot's own (`<root>/cache/cargo`, or
  its lease's) and a base dir of the slot's server, so its value is stripped to the same text as CI's (the ci-actions
  rust-cache action exports `CARGO_HOME` and lists it in its base dirs too). Stripping the variable is not enough on its own
  (w8324, measured on BEAST): a proc-macro's rustc metadata records the absolute paths of its registry sources, and sccache
  hashes a proc-macro by that metadata, so a slot with its own cargo home missed every crate that uses a derive macro and every
  crate after those, 138 of 429 Rust compiles against CI's entries. On Windows `take` therefore also exports
  `CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_RUSTFLAGS=--remap-path-prefix=<its cargo home>=/cargo`, as ffu's `ci.yml` sets it with
  the runner's cargo home on the gate, `check` and `test`, and in repeat.yml and culprit.yml, on Windows; the path in it is a base dir, so the value hashes the same
  on both sides. Remapped on both sides, a clean build hit 423 of 427 real Rust compiles in PR #1997, against entries from another cargo home (not CI's: CI had no remap then; the 4 misses: khronos_api's generated
  sources and gl_generator, ring's C objects and sdl3-sys's CMake build carry their target folder's path). Since w8433 `take` sets
  it on every OS, in the host target's variable (`cargoHomeRemapVar`: `CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_RUSTFLAGS` on Linux,
  `CARGO_TARGET_AARCH64_APPLE_DARWIN_RUSTFLAGS` on an ARM Mac), **after** what that variable already has (on Linux CI's linker
  flag: `-C link-arg=-Wl,--compress-debug-sections=zlib --remap-path-prefix=<cargo home>=/cargo`), the order ffu's `check` (Linux,
  biscuit's ffu-gpu runners) and culprit.yml's Linux leg append it in (ffu #1837). Before, a clean biscuit slot build hit 270 of
  407 Rust compiles against `check (Linux)`'s entries (measured). The Linux gate, check-oracle and check-release do not set it
  (FFBox's warm workspaces are built without the linker flag, so a slot never shared their keys), and ARM macOS has no CI runner
  (w6836): a Mac slot's remap only lets slots with different cargo homes share entries. A test fills with
  CI's environment from one folder and hits from a slot's in another (real sccache, `FF_TEST_SCCACHE`), and misses when
  `CARGO_PROFILE_DEV_DEBUG` or the slot's remap is left out (the test crate has no registry dependencies, so it shows the keys
  match, not that the remap takes the path out of rustc's output: the biscuit measurement shows that). The variable is picked by Node's `process.arch` (an x64 Node under
  Rosetta picks `X86_64_APPLE_DARWIN`, which matches what its x64 cargo builds for). A `cargoEnv` setting for that variable on
  Linux or macOS holds the other flags only: `take` appends the remap itself.
- **Slots check out LF; the ffu_\* crates still miss CI's entries while slots build them with plain rustc (w8431, w8459).** ffu's `ci.yml`
  builds and tests with `RUSTC=rustc RUSTC_WORKSPACE_WRAPPER=clippy-driver CLIPPY_ARGS=-D__CLIPPY_HACKERY__warnings__CLIPPY_HACKERY__`
  on the gate, `check`, `check-oracle` and `test` (w7943: the test build is the clippy run), not on `check-release`. A slot's
  build of the 23 ffu_\* rlibs never shares CI's sccache 0.20.1 keys for them, for three reasons:
  - **The slot's files have CRLF line endings; CI's have LF.** sccache hashes the bytes of each file a crate reads
    (sources, the root `Cargo.toml`, and `include_str!` and `include_bytes!` data). `take` checks a slot out with the
    worker's git. For a Low worker on Windows that is FF Factory's PortableGit, whose `etc/gitconfig` sets
    `core.autocrlf=true` (`V:/ffw/tools/git` on LothDesktop, `server/agentGit.ts`). The runners use the machine's Git for
    Windows. ffu's
    `.gitattributes` has no rule for `.rs` or `.toml`. On LothDesktop every slot's `crates/ffu-lint/src/lib.rs` had 82 CRs
    and the runner checkout's had none. **Fixed by w8459:** `ensureRepo` sets `core.autocrlf=input` in the shared clone
    (`V:/ffw/ffu-sandboxes/repo`; a clone's own value beats PortableGit's system one, and every slot worktree, a worker's own
    git in it included, reads it), so slots check out what is committed, as CI does. `input`, not `false`, keeps a CRLF
    line an editor writes out of a commit; ffu's `*.cmd text eol=crlf` still checks out CRLF. Checkouts made before keep
    their CRLF copies (git rewrites only the files a checkout changes), so `prepare` (on a clean tree, after rescuing any
    work) deletes each file `git ls-files --eol` shows `i/lf w/crlf` without an `eol=crlf` rule and checks it out again,
    once; the first take of an old slot says how many it rewrote, and cargo rebuilds those crates once. A take does this
    once the slots' lock is free (w10397: reading every file held it 17 to 63 s on LothDesktop); the slot is its own by then. A CRLF file whose
    index stat is stale shows as modified under `input` with an empty diff; the four LothDesktop slots showed the same
    changes under `true` and `input` (0, 0, 138 and 50 files), so `input` is no worse here than `true` (measured). Registry dependencies are the same bytes on both sides, so they are expected to
    hit (not measured against CI here).
  - **clippy-driver's dep-info lists `CLIPPY_ARGS` and `CLIPPY_CONF_DIR` as env-deps**, and sccache hashes every env-dep's
    value.
  - **Cargo hashes the `RUSTC_WORKSPACE_WRAPPER` string into a workspace crate's `-C metadata`**, and sccache keeps that in
    the key (`libffu_lint-aae09db23807fd8f` plain, `-3c2b8f13fed23395` through clippy-driver).

  All three must match. Measured on LothDesktop, ffu 415082e84d:
  - Slot builds with CI's three values but CRLF sources read none of the ffu_\* entries CI's check jobs had written there.
  - Then `crates/ffu-lint` and the root `Cargo.toml` were checked out with LF and `cargo build -p ffu-lint` was run with
    CI's values. That hit CI's entry: sccache showed 1 hit and 0 misses (not saved), the output was
    `-3c2b8f13fed23395`, and the entry's mtime (sccache sets it on a hit) moved. ffu-lint has no dependencies, the easiest case: the other 22 crates
    were not measured.

  Two ways remain to make slots hit, now that slots are LF (on Windows; slots elsewhere are probably LF already, a guess,
  not measured):
  - **(a) Slots build like CI.** This breaks builds CI never lints. `CLIPPY_ARGS` must be CI's exact `-D warnings` value to
    share a key, and take's exports reach every cargo command in a slot. A release build, another feature set or a single
    package would then fail on any warning in a workspace crate.
    - ffu's release `ffu-headless` already warns: `MENU_EMBOLDEN` is never used in
      crates/ffu-ui/src/text.rs (check-release on b8af90cc0d), so such a build would fail today (inferred, not run).
    - Exporting CI's values only for the `cargo test --workspace` build would avoid that, but `take` sets a shell's
      environment, not one command's.
    - It may also be slower, since `--test` builds and binaries are never cached and would be linted every time. Clean
      `cargo test --workspace --all-features --no-run` legs took 259 s and 389 s longer through clippy-driver. But that was
      one run each, in order on a shared cache, on a busy machine where two plain legs differed by 322 s, so this is
      not settled.
  - **(b) CI also writes plain-rustc entries.** That is a second build of the 23 rlibs in each such job, on runners that are
    short of CPU. With LF slots it should hit (a prediction, not measured).

  Measured with LF slots (w8459, LothDesktop, ffu 415082e84d, clean `cargo test --workspace --all-features --locked
  --no-run` from an empty target):
  - **CI's three values (leg LFC): 13 of the 23 ffu_\* rlibs hit CI's entries.** Each hit's cache file was created at
    01:17, 01:18 or 04:46, when CI's jobs ran, and was read during the leg. The 10 misses were ffu_agent, ffu_bots,
    ffu_gateway, ffu_headless, ffu_mcp, ffu_oracle, ffu_platform, ffu_render, ffu_server and ffu_ui. Why those 10 missed
    was not settled (a guess: CI's local entries for them came from jobs with other features or flags than
    `--all-features`). sccache: 419 Rust hits, 10 misses; 508 s.
  - **Plain rustc (leg LFP): 1 of 23 hit**, ffu_testdir, from an entry written on this machine at 07:02, not by CI. sccache:
    407 Rust hits, 22 misses; 526 s.
  - Hits and misses were split by each cache file's creation time against the leg's start (sccache moves the mtime on
    a hit, so mtime alone counts both). Registry dependencies hit in both legs.
  - The legs took 508 s and 526 s: one run each, in order, on a busy machine where two earlier plain legs differed by
    322 s, so the 18 s gap is noise. So these legs show no time gain for (a): a guess is that linting the uncached `--test` builds and
    binaries costs about what the 13 hits save. Not settled either way.

  **Decision (lothsahn, 2026-12-05): (c), neither.** Slots keep plain rustc and CI writes no extra entries, as measured above. A worker who wants CI's lint locally runs it on purpose, as
  ffu's `docs/testing.md` says (`cargo clippy --all-targets` or the wrapper form).
- **The breaker** (`machine/compileCacheBreaker.ts`). A slot server with the remote level reads the LAN cache server on every
  miss, and a server that accepts and never answers holds each read for its timeout, whatever the `take` found when it
  started the server. So every 5 s, while any slot's server has the remote level (read from the server's own
  `--show-stats`, which starts nothing on 0.20.1), the daemon asks `<url>/v1/health` (connect 1 s, 2 s in all) and, when that is 2xx, the store behind it, a GET of
  `<url>/cache/Final-Factory_ffu/.sccache_check` (the request sccache's own check makes; the same 1 s and 2 s): any HTTP code from
  the store counts as answering (a 404 is a store that works), only a timeout or a refusal fails, since a health endpoint can be
  up while the store behind it stalls. All of it is asynchronous (execFile with timeouts, fs.promises): the daemon's event loop is never held. After **two failures in a
  row** it takes the remote level from each such slot: it rewrites the slot's conf file with no remote level (atomically), stops the slot's server
  (`--stop-server`), leaves `remote-tripped` in the slot's `sccache-tmp` and logs one line for the trip; builds in flight on that
  server fail their request and `SCCACHE_IGNORE_SERVER_IO_ERROR` runs them plainly. **The program the daemon runs is only its own copy** (w8105): `<appDir>/tools/sccache-0.20.1`, never `FF_SCCACHE`'s
  `<root>/tools` one, which a fenced worker on macOS or Linux could swap; it runs it inside the player fence
  (`machine/playerFence.ts`, nothing opened to writes) with PATH, the home and temp variables and `SCCACHE_SERVER_PORT` only
  (`SystemRoot` too on Windows, where the fence is none). Until an update places that copy, or where the fence cannot run, the
  breaker is off, with one log line. The daemon's slot sweep gets none of the `FF_SCCACHE*` / `FF_COMPILE_CACHE_*` variables
  either. **The daemon never starts a server**: it is not
  inside the fence that agents and their builds run in (Seatbelt, Landlock, the low-integrity launcher), and a server it started
  would run the slot's rustc and proc-macros outside it. The slot's next server is started by its own client, the build's sccache or
  `ffu-slot take` / `where`, inside the fence, and it reads `SCCACHE_CONF`, so it comes up with the local level alone, whatever
  else the shell exports; a test runs the real program through that and a source scan makes sure the daemon passes `--start-server` nowhere. The remote level comes back **only at the next `take` after the cache server answers
  again**: it finds the marker, writes the conf file with the level, restarts the server and removes the marker (with the cache server still down
  the local-only server is kept and the marker stays). `where` never stops or starts a server for it, since the server may be
  mid-compile: while the marker stands `where` prints the local level alone, which is what the server it finds has. A server
  that came up with the remote level again (a conf file rewritten by a `take` that found the cache server up, then the server
  stalling again) is taken from again at the next look. A server with no remote level, one that is not the slot's (a runner's: other base dirs) and a slot with no
  server are not looked at, and no health check is made while none has the remote level.
- **The loopback route, closed (w8066), except to Windows runners (w8219, accepted risk).** sccache 0.20.1 runs whatever
  compiler path a client names, with the server's own rights, so a fenced worker must reach no server that runs outside
  its fence; on Windows a Low worker can still reach a CI runner's server (see the runners' ports below). Before w8066 it could: the fences left
  loopback open (measured on m3: a fenced shell connected to a listener on pool port 4555), a CI runner's server sat on a
  pool port named in `<runner work>/.ff-compile-cache.env`, and every agent, fenced or not, had the slots' ports.
  - **Slot servers listen on their holder's own UNIX socket on macOS and Linux**, not a port (`compileCache.ts`
    `slotServerAddr`, `SCCACHE_SERVER_UDS`): on macOS the path `<root>/sccache-sock/<tag>/<hash of the slot's temp
    folder>.sock`, on Linux the abstract name `ffw-sccache-<hash of the slot's temp folder>-<tag>`; `<tag>` is the first 12
    hex digits of the SHA-256 of the holder's `FF_SESSION_ID`, the hash 12 hex digits of SHA-256. On macOS the daemon makes
    `<root>/sccache-sock` (mode 0700) at its start, outside every folder workers write (it is not in `openChildren`), and
    `take` makes the holder's `<tag>` folder in it. Seatbelt refuses writes, hard links (`file-link`, checked on the
    link's source) and socket connections in the whole `sccache-sock` folder, then gives the holder's own `<tag>` folder
    back (`workerFence.ts` `sccacheRules`). The socket's folder matters, not only its path: the first layout
    (`<slot>/sccache-tmp/srv-<tag>.sock`, with a rule on the socket's name) sat in `ffu-sandboxes`, which every worker
    writes, so a worker could hard-link the socket, or rename it or its folder, to a name the rule did not match and
    connect (review w8167). Names in another holder's folder can be listed; a name gives no route in. Stale `<tag>`
    folders are not swept yet (a few bytes each). Landlock gives fenced agents `--scope-abstract-unix` (ABI 6+), so an abstract
    socket made outside the agent's own domain is refused, and their `DISPLAY` is rewritten to its path form for X.
    A new holder does not stop a previous holder's server; it ends at its 600 s idle timeout. Windows keeps a port per slot
    (`FF_SCCACHE_SLOT_PORTS`).
  - **On a machine that fences its workers, only fenced agents get the compile cache** (`compileCacheReach`): a standing
    agent outside the fence gets no `FF_SCCACHE` and no ports, so no slot server runs unfenced.
  - **The runners' ports are denied to fenced processes**: 4226 (sccache's default) and 4300-4999 but 4369 (epmd), by
    Seatbelt rules on macOS and `ff-landlock.py --deny-tcp` (Landlock ABI 4+) in every write-lock rule on Linux. Where a
    fence cannot deny them the daemon writes no runner cache file, so runners build uncached (`runnerCacheSafe`): Linux
    with `writeLock` on a kernel below Landlock ABI 4. **Windows is an accepted risk (w8219)**: Low integrity has no port
    rule, so a Low worker can reach a runner's server and have it run a compiler path of its choosing, unfenced. Without
    the runners nothing fills the machine folder and Low slot builds never hit (0 hits, 146 misses, measured by w8090),
    and no fix exists in stock sccache 0.20.1 (its Windows server is TCP only; a patched fork refusing Low clients by a
    Medium-labelled named pipe or a peer integrity check was designed in report r428). lothsahn, 2026-12-04: "Do neither.
    Close this as an accepted risk and enable the cache on windows". So a Windows runner keeps its cache file under
    `workerIntegrity: "low"`. Other OS accounts reaching the cache are left open too (lothsahn: "Let's just leave the
    security risk open for now."). The port rule names ports, not addresses: it refuses those ports on every host, a remote one too
    (a fenced worker cannot reach `example.com:4433` or `:4443`), and every loopback form (`127.0.0.1`, `0.0.0.0`, `::1`;
    all three are in the live test). TCP Fast Open (`sendto` with `MSG_FASTOPEN`) connects without `connect(2)`:
    Landlock ABI 4+ only refuses it on kernels carrying the upstream fix `landlock: Fix TCP Fast Open connection bypass`
    (backported to Ubuntu `resolute` in `linux 7.0.0-41.41`, LP: #2169641; unpatched kernels such as `7.0.0-38-generic`
    let `tcp_sendmsg_fastopen()` bypass `LANDLOCK_ACCESS_NET_CONNECT_TCP`, w9588); the Linux live test sends
    `MSG_FASTOPEN` to a pool port on both `127.0.0.1` and `::1` and asserts it is refused.
  - **Tests**: `server/w8066SccacheFence.test.ts`. The whole macOS profile is compiled by libsandbox on every Mac run (inside
    a fenced worker too; m3, 2026-12-03); the kernel's refusals run on CI's macOS runner (worker-update.yml), since a fenced
    worker cannot nest `sandbox-exec`, and on Linux where the kernel has ABI 4. The macOS live test connects to
    another holder's socket directly, through a symlink, through a hard link made in a slot folder, and after renaming
    that holder's folder and the whole `sccache-sock` folder, and each is refused.
  The runners' servers are READ_WRITE for every job since w8290: a push to main writes into the job's own folder (ci-actions#2),
  which the runner publishes after the job; every other job writes the machine folder directly.
- **Known limit: the program, with `sharedLock` not in effect `on`** (w8107). On macOS and Linux a fenced worker can write
  `tools/sccache-0.20.1/` and its stamp `tools/sccache-0.20.1.json` while `sharedLock` is off (the default), `warn`, or `on`
  held to warn (the daemon decides once at its start; [worker-fence.md](worker-fence.md) "Per-slot fence"). It can then put a
  program of its own there with a stamp that matches it, and every runner's job (a push to main's included) runs that program,
  outside any fence, as the runner's rustc wrapper (`FF_SCCACHE` in its `.ff-compile-cache.env`); so does a slot's `take`,
  inside the taker's fence. Until w8105 (the daemon side) merges, the daemon's breaker runs it too, unfenced, with the
  daemon's environment (`--show-stats` while `url` is set, `--stop-server` on a trip). Under `on` the folder is locked; the stamp file beside it is not in
  the lock list, but rewriting it alone only makes the stamp check fail, which turns the cache off. On Windows the folder is
  Medium under every setting. Note on the **player fence** (`machine/playerFence.ts`, the one the daemon's timed-run players
  run in, w5564): it limits writes (and, on Linux with Landlock ABI 6 or later, signals), not reads or the network, so a program run inside it can still
  read what a worker's read fence denies and send it to any address. It is no answer to a replaced program.
- **Hard links across worker folders (w8365, follow-up of w8297's review).** A path fence cannot tell a hard link from the
  file it names: a name in a folder a worker may write, for a file it may not, lets the worker reach that file. On macOS and
  Linux it can write it through the name wherever the file's own mode lets the worker's user. On Windows the file's Medium
  label still refuses a Low worker's write, but **a Low worker may move or delete that name** (measured on GitHub's Windows
  runner, `server/w8365LinkMove.test.ts`, run 47485077325 and again on #2000's head): a rename needs DELETE on the file or
  FILE_DELETE_CHILD on its folder, and the Low folder grants the second. A link a Medium process made in a Low folder can
  therefore be moved over `cache/sccache/CACHEDIR.TAG` (exit 0, `1 file(s) moved.`), or to any other name a Medium process
  writes by name, and the runners' Medium sccache server's next write of the tag lands in the Medium file. A Low worker still
  cannot make such a link itself (w8297, `server/w8297LinkFence.test.ts`).
  - *The daemon's own links* (every `linkSync`, `ln` and `mklink /H` in `server/` and `machine/`, read for w8365). One put a
    file a worker may not write into a folder it may: `machine/timedRunner.ts` filled the timed-run player slots
    (`<root>/players/<slot>/player`, writable by workers while `sharedLock` is off) with hard links to the timing builds in
    `<root>/timing/builds`. Since w8365 a slot gets **copies** (clones on APFS, Btrfs, XFS and ReFS), and a slot that still
    holds the old links is refilled with copies at its next run (the check compares file ids as bigint: on ReFS they pass
    2^53). Three others link inside folders a worker writes: the compile cache's port lock (`machine/compileCachePorts.ts`),
    the slot caches' publish (`machine/slotCaches.ts`) and the lab fixtures (`machine/labFixtures.ts`). macOS `link()`
    follows a symbolic link at its source (xnu's link.2), so a worker that swapped the source for a symlink between the
    daemon's look and its link would get a second name for any file. They now go through `linkSame` (`server/fsLink.ts`),
    which checks the new name is the file the caller made and removes it at once if it is a second name of another one.
    The rest make links only in folders workers cannot write, or to files they already may (`server/durable.ts`,
    `server/review.ts` on the portal, `sessionGit.ts`'s tools, `buildGate.ts`, `runnerEnv.ts`), and no git clone or
    alternates path links the main clone's objects into a worker folder (alternates are a path, not links).
  - *The disks.* Measured on lothdesktop (2026-12-05, `scripts/hardlinkAudit.mjs` over every top-level folder of `V:\ffw` but
    the main clone, the daemon's and `secrets`: 6,083,961 files in 46 min; 781 folders this Low process could not read are
    not in it). 54,033 files have more than one name, in 18 groups. **One group was a gain, now fixed:** 680 of the main
    clone's LFS objects had names in `sandboxes/slot1/.git/lfs/objects` and `sandboxes/slot4/.git/lfs/objects`, each
    file Medium-labelled in the slot's Low folder. A slot repo (machine/slotRepo.ts) borrows the main clone through
    `objects/info/alternates`, git-lfs takes `<alternate>/../lfs/objects` as a reference store, and it hard-links an object
    from there before it would copy (git-lfs `lfs/util.go` LinkOrCopy: `os.Link`, a copy only when that fails; no setting
    turns it off). The daemon's checkouts in a slot (provision's `reset --hard`, a switch) may make the link; a Low
    worker's own cannot (w8297). Since w8365 `machine/lfsUnlink.ts` replaces each such object with a clone of its own,
    after provision's checkout, after a switch, and once per slot at each daemon start. The clone is made in the daemon's
    own temp folder (`<root>/tmp-daemon`, same volume, closed to workers) and must hash to the object's id before it is
    renamed over the link, so a name swapped for a symbolic link shows the worker no copy of another file; every folder on
    the way is checked to be a real folder (not a link or junction) before it is read and again before the rename; and a
    slot whose sweep left something is swept again only after 6 hours, not at every tick (w8387's review). A worker's own `git lfs pull`, `git lfs checkout`,
    `git checkout -- <file>` or `git restore` between those sweeps tries the same link (w8403, measured: unfenced, 4 of 4
    on macOS, Linux and Windows). Fenced, with the store lock on (machine/storeLock.ts, the main clone read-only to
    workers), the kernel refuses it and git-lfs copies the object from the main clone instead: warm, nothing downloaded,
    one name per object (`machine/lfsWorkerLink.test.ts`: Landlock on Linux and the Low label on Windows in CI, Seatbelt on
    macOS where sandbox-exec can run; measured live on m5 under the deployed worker profile, a link to a file the fence
    keeps read-only fails with EPERM). With the store lock off a worker may write the main clone's objects directly, so a
    link gives it nothing more. So the gap is closed by the fences, and the alternates path stays as it is: hiding the
    store from git-lfs (an alternate written with a trailing slash) would also stop the copy and send each miss to GitHub.
    The rest
    stay inside one area and give nothing: the uv cache's own links (`cache/slots/<slot>/uv`, 51,928), cargo's
    `target/release` and `deps` copies of one binary in each ffu slot, rustup's proxies in `ffu-runners/cargo/bin`,
    `tools/git-session/<id>`'s links to one tool file, git objects inside test clones in one agent's temp folder, and 3
    files Claude Code linked between one session's temp folder (`tasks/*.output`) and its own transcript folder
    (`claude/projects/.../subagents`). lothdesktop has no `timing` folder, so the timed-run links above were not there.
    The other machines' audits are w8367 (BEAST), w8368 (biscuit), w8369 (lothlaptop), w8370 (m3) and w8371 (m5), run with
    `scripts/hardlinkAudit.mjs` (read only; `node scripts/hardlinkAudit.mjs <root> <out.json> <folders...>`, the same list as
    `find <folder> -xdev -type f -links +1` with each file's other names resolved).
  - *Not done:* jobs other than a push to main (tags, `workflow_dispatch`, culprit and repeat runs) still write the machine
    folder directly rather than a folder of their own (w8297's N3); left as it is, since what they can reach there is what a
    worker already can while `sharedLock` is off.
- **What was measured, and what was not.** In a two-folder build of a registry crate with v0.20.1 on macOS, a CARGO_HOME
  shared by the two checkouts gave hits across them with or without `SCCACHE_BASEDIRS`; with a CARGO_HOME of its own for
  each checkout there were no hits even with both listed, so `BASEDIRS` had no effect that could be seen. Slots share one
  CARGO_HOME, `<root>/cache/cargo`; under `ffuSlotLease` (w5616) each slot has its own CARGO_HOME, and then a registry crate's
  path differs per slot and, as measured above, is not hit (the CARGO_HOME variable's own value is stripped of the base dirs
  and hashes the same). **Since w8290 a slot writes its misses,
  so slots hit one another's entries as well as what the CI runners filled** (measured on macOS, real sccache 0.20.1: a second
  server on the same folder hits the first one's miss); a runner hits a slot's only when its CARGO_* equal CI's (above). A build that
  gets no hit builds as it did. The Windows form of `SCCACHE_BASEDIRS` (forward slashes, `;`) has not been run on a Windows machine, and nothing here has been run on Linux or Windows.

## Shared caches: one cargo home, one store, a throwaway target (w8814, daemon.json `ffuCacheShare`)

A prototype, on for LothDesktop only (lothsahn, w8814: "I want to trust the workers. We need to share data as much as
possible to reduce disk, and we need compiles to go faster. However, I'm worried about things like baked in absolute
paths, which is a form of cache poisoning"). Off everywhere else, and no machine's standard turns it on: the rollout is
lothsahn's to decide. Set it through the ops worker (`machine_update` with `ffu_cache_share: "on"`) or the installer
(`--ffu-cache-share on`, `-FfuCacheShare on`); the daemon then gives each agent `FF_FFU_CACHE_SHARE=on`, and an
`ffu-slot take` after that is in the mode. A slot switches over at its next take; nothing is wiped under a holder.

What the mode changes for a slot:

| | Before (`off`) | With `ffuCacheShare` `cargo` (w9593) | With `ffuCacheShare` `on` (w8814) |
|---|---|---|---|
| Cargo home | one per slot (`ffu-sandboxes/<slot>/cargo`, the lease) | one for every slot: `cache/ffu-shared/cargo` | one for every slot: `cache/ffu-shared/cargo` |
| sccache store | `cache/sccache`, 10 GiB, shared with the CI runners' servers | unchanged (`cache/sccache`) | `cache/ffu-shared/sccache`, 40 GiB at least (`compileCache.gb` when that is more), slots only |
| `SCCACHE_BASEDIRS` | the slot's checkout, cargo home and target's folder | unchanged | none, and take unsets one an earlier take left in the shell |
| `--remap-path-prefix` of the cargo home | set | unchanged | not set |
| The cross-machine server (`compileCache.url`) | read when it answers | unchanged | not used |
| A released slot's target | stays warm for the next holder | stays warm for the next holder | set aside in one rename under the slots lock, then deleted |

**Why no base dirs.** `SCCACHE_BASEDIRS` strips the listed folders from a compile's key, so two slots get the same key
for a crate that reads its own path at compile time (`env!("CARGO_MANIFEST_DIR")`, `env!("OUT_DIR")`), and one slot is
handed the other's build with the other's path in it. Measured before w8814: `cargo test -p ffu-lint` ran another slot's
`tools/` scripts (32 of 34 tests), and sdl3-sys's build script failed on another slot's cargo registry path. Without
base dirs sccache's key holds the compiler's whole command line and the `CARGO_*` variables cargo sets, absolute paths
included. So:

- a registry crate has the same paths in every slot, because the cargo home is one folder: every slot shares its build.
  That is the bulk of a cold build;
- a crate of the workspace, and anything that reads a build script's `OUT_DIR`, has the slot's own path in its key: it is
  served only to a build at the same path, which is the same slot. No slot can be handed a path that is not its own.

What is given up is sharing the workspace's own crates between slots. They are the crates a worker's branch changes,
and ffu's own check, `tools/canary_checkouts.py`, fails a cache that shares them wrongly.

**Why sccache and not cargo's own shared build folder.** Cargo 1.94 has `build.build-dir` (stable), which may point
several checkouts at one folder of intermediate files. Cargo holds that folder's lock for a whole build, so four slots
on one build-dir would build one at a time, and its fingerprints hold a workspace crate's path, so the slots would
share only the registry crates, which sccache shares already without a lock. Cargo's docs name sccache as the tool for
sharing builds across workspaces (doc.rust-lang.org/cargo/reference/build-cache.html, "Shared cache").

**Why one server per slot still.** Each slot's own sccache server (its port from the registry) writes the one store. A
single server for the machine would have to be the daemon's, run every worker's compiler outside the worker's fence,
and write files a Low-integrity worker cannot replace. The cost of several servers on one folder: each keeps its own
list of what the folder holds, read when it starts, so a crate another slot compiled after this slot's server started
is compiled once more here, and each server evicts by its own count. Take starts the server anew, so every take begins
with all that the store holds.

**The target.** `ffu-slot release` renames `<slot>/target` to `<slot>/target.gone-<ms>` while it holds the slots lock
(`setTargetAside`), so the next holder never waits for a delete, and the folder is deleted afterwards: by the daemon
once it answered (`ffuSlotRpcHandler`, `dropTargets`), or by the worker's own `ffu-slot` where the lease is off
(`dropTargetsSync`). A target that will not move (on Windows, a program still running from it) stays as it was, and a
`target.gone-*` a delete left behind goes with the slot's next release. A slot that is held all day is not released, so
its target still grows until its holder's request ends; the clean-up rule `ffu-slot-target` (above) is unchanged.

**The CI runners** keep `cache/sccache` and their base dirs. The path they could be handed was the same hazard; ffu's
`ffu_lint::repo()` now finds its checkout when it runs (ffu's `tools/check_baked_paths.py` holds the list of the
compile-time paths left).

Code: `machine/compileCache.ts` (`compileCacheLines`, `ffuSharedCargoHome`, `ffuSharedSccacheDir`),
`machine/ffuSlots.ts` (`cargoHomeFor`, `sharedCacheEnv`, `setTargetAside`, `dropTargets`), `machine/sharedLockPaths.ts`
(`cache/ffu-shared` is a folder workers write). Tests: `server/w8814FfuCacheShare.test.ts`.

## Windows Firewall: ffu-server (w5442)

lothsahn, 2026-11-24: "What ports does ffu-server need? These should be added for all the ffu sandboxes so that it can
start servers always".

Windows Firewall adds inbound Block rules for a new program path the first time it listens beyond loopback, and a block
beats any allow, so a shard on a fresh slot could not take a peer from another PC. The worker install and every tools
rollout keep the group **"Final Factory ffu-server"** (`scripts/worker/firewall.ps1 -FfuServer`, the paths from
`machine/ffuSlots.ts` `ffuServerExes`): one inbound TCP allow rule, every profile, from Tailscale only (`100.64.0.0/10`,
`fd7a:115c:a1e0::/48`; loopback is never filtered), for each of

- `ffu-sandboxes\slot<N>\target\debug\ffu-server.exe` (a dev build),
- `ffu-sandboxes\slot<N>\target\release\ffu-server.exe` (release and bench),
- `ffu-sandboxes\slot<N>\bin\ffu-server.exe` (a script's copy),

for N = 1..4 (`FFU_SLOTS_DEFAULT_MAX`; slot ids are the lowest free number), whether or not the slot exists yet, so a new
slot is covered. The rules go by program, not port: ffu-server's ports come from flags and port 0 picks a free one.

Its listeners, all TCP (ffu has no UDP socket): `--listen` (the client port, default `127.0.0.1:7777`), `--peer-listen`
(a shard's peer port; `g3.sh` and `soak.sh` use `47100+k` for shard k), `--standby-listen`, `replica --listen`,
`directory`'s own address in `--peers`, `proxy --listen`; `--control` is loopback only. A copy anywhere else (a temp
folder, `C:\ProgramData\ffu\soak-bin`) has no rule: run it from the slot's target or `bin`. Macs (firewall off) and
Linux need nothing.
