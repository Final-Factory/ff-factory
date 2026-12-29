# The worker write fence (macOS, w5333 trial)

lothsahn (w5333): "Regardless of user the workers should only write to the v: on windows. Ideally they'd only be allowed
to do that." On a Mac the worker root is `~/ffw` (docs/worker-root.md), so the fence is: a sandbox agent writes only in
`~/ffw`, and every other write is refused by the kernel.

**Off by default.** `"workerFence": "seatbelt"` in a Mac's daemon.json turns it on for that machine's sandbox agents (the
daemon reads it at start; check it after a redeploy rewrites daemon.json). On another OS, with no `root`, or without
`/usr/bin/sandbox-exec`, the setting logs one line and agents run unfenced.

## What protects a machine, and what does not (w5556, from the w5451 audit)

**The text guard is not protection.** `server/guard.ts` (and `standingGuard.ts`, `secretGuard.ts`, `privacyGuard.ts` and the
other guards it calls) match only the text of a command or tool call. They catch the careless mistakes of a well-meaning
worker: a force push, killing the wrong editor, a delete outside the install folder. A script file gets past them
(`guard.ts:30-34` says so), and so do `execute_code` in the worker's own editor and a junction. They do not stop a determined
or hijacked worker (prompt injection through a Discord message, an issue or a web page), and no doc or prompt may call them a
sandbox, a boundary or protection.

**The real protection is three things the worker cannot edit around:**

1. **The OS write fences** (this page and docs/worker-root.md section 4): Windows Low integrity, macOS Seatbelt, Linux
   Landlock. The daemon, the agent host and its hooks stay outside them.
2. **The read blocks**: what a fenced worker may not read (secrets, the daemon's folder, the machine's gh login and the
   Keychain). Today the fences are write-only, so these are not closed yet (below).
3. **Daemon-side checks**: the daemon and the portal verify what a worker asks for (a machine's session report sets only run
   state, machine updates install exactly the verified commit, the evidence check runs a file only the daemon wrote).

**What each fence covers today** (sourced from the w5451 audit, whose Windows findings were measured on BEAST and whose Mac and
Linux findings are sourced, not yet probed on a live fenced worker; the probe legs are w5462 m5/m3, w5463 biscuit, w5464
LothDesktop):

| | Covers | Does not cover |
|---|---|---|
| Windows Low integrity | writes outside the root, registry under HKCU\Software, scheduled tasks, shutdown (measured on BEAST); writes to `daemon`, `secrets`, `ffu-runners`, `tools\node`, `tools` itself (w5717; its other folders stay Low) | reads of anything, including `secrets\`; writes to every other sandbox, instance portals, `claude\` and players inside the root; signalling or injecting into other Low workers' processes; the network; code that runs above the fence (the instances updater task, a Medium editor, the daemon's `git status`); the sccache servers on loopback (sccache 0.20.1's server runs any compiler path a client names, with the server's rights; Low integrity has no port rule; a fencing machine gives no Medium agent the cache, w8066, but the CI runners keep their cache file and their servers are reachable from Low, an accepted risk (lothsahn, w8219), docs/ffu-sandboxes.md "The loopback route"); the local compile cache `cache/sccache`, whose trust level is the machine's user: a pull request job's code runs as the same user, unfenced, and can plant entries a slot's build then uses (w8290: every build writes it, a slot's server READ_WRITE where its fence lets it and READ_ONLY where `sharedLock` on locks the folder; where a worker can write the folder, a link it plants there can have a runner's unfenced sccache overwrite a file outside the fence, review w8290, a follow-up) (a Low worker cannot write it only with `sharedLock` in effect `on`, not off, warn or an `on` held to warn; `tools\sccache-0.20.1` is Medium under every setting) |
| macOS Seatbelt | file writes outside the root; signals to processes outside the fence (`SIGNAL_RULES`, w5562); other conversations' transcripts in the root's Claude home (w5563, docs/transcript-seal.md); with the read fence `on`: reads of `~/.ssh`, browsers, `~/.config/gh` and the Keychain, Keychain services and preference writes (w5553, w5560, "Owner secrets" below); preference writes also with `workerPrefFence` (w5659) | with the read fence off: those reads; preference writes through cfprefsd unless `workerPrefFence`; other sandboxes inside the root; the network but for the sccache servers outside the fence (sccache 0.20.1's server runs any compiler path a client names, with the server's rights; w8066 refuses their ports 4226 and 4300-4999 but 4369 on every host, not only loopback, so `example.com:4433` is refused too, and other holders' slot sockets, whose folder `<root>/sccache-sock` workers cannot write, link from or connect into but for their own `<tag>` folder; docs/ffu-sandboxes.md "The loopback route, closed"); the local compile cache `cache/sccache`, whose trust level is the machine's user: a pull request job's code runs as the same user, unfenced, and can plant entries a slot's build then uses (w8290: every build writes it, a slot's server READ_WRITE where its fence lets it and READ_ONLY where `sharedLock` on locks the folder; where a worker can write the folder, a link it plants there can have a runner's unfenced sccache overwrite a file outside the fence, review w8290, a follow-up), and so can a fenced worker while `sharedLock` is not in effect `on`; with `sharedLock` off (the default), `warn`, or an `on` held to warn, writes to `tools/sccache-0.20.1` and its stamp, so a fenced worker can replace the program the runners run outside any fence (w8105 is fixing the daemon side, docs/ffu-sandboxes.md "Known limit: the program"). The daemon's player fence (w5564, below) limits writes, not reads or the network |
| Linux Landlock | file writes outside the root; with `transcriptLock` on, other conversations' transcripts (w5702, docs/transcript-seal.md) | reads; signals on a kernel before Landlock ABI 6 (from 6 a command signals only its own domain, w5562); other sandboxes inside the root; the network; the systemd user bus (`systemd-run --user`, guess); the sccache servers outside the fence (sccache 0.20.1's server runs any compiler path a client names, with the server's rights; w8066 refuses ports 4226 and 4300-4999 but 4369 at Landlock ABI 4+, on every host, and by TCP Fast Open too on kernels with `landlock: Fix TCP Fast Open connection bypass` — Ubuntu `7.0.0-41.41+`, w9588; unpatched ABI 4+ kernels such as `7.0.0-38-generic` let `MSG_FASTOPEN` bypass `LANDLOCK_ACCESS_NET_CONNECT_TCP` — and abstract sockets made outside an agent's domain at ABI 6+; docs/ffu-sandboxes.md "The loopback route, closed"); the local compile cache `cache/sccache`, whose trust level is the machine's user: a pull request job's code runs as the same user, unfenced, and can plant entries a slot's build then uses (w8290: every build writes it, a slot's server READ_WRITE where its fence lets it and READ_ONLY where `sharedLock` on locks the folder; where a worker can write the folder, a link it plants there can have a runner's unfenced sccache overwrite a file outside the fence, review w8290, a follow-up), and so can a fenced worker while `sharedLock` is not in effect `on`; with `sharedLock` off (the default), `warn`, or an `on` held to warn, writes to `tools/sccache-0.20.1` and its stamp, so a fenced worker can replace the program the runners run outside any fence (w8105 is fixing the daemon side, docs/ffu-sandboxes.md "Known limit: the program"). The daemon's player fence (w5564, below) limits writes and signals (Landlock ABI 6 or later), not reads or the network |
| Any OS | | a worker is not walled off from other workers' sandboxes inside the root (w5451 items 7 and 8) |

**Resource caps** are not a fence, but they bound what one worker can use: memory, processes and temp disk per worker
(w5554, docs/worker-caps.md, with the ways a hijacked worker can still escape them). They start in warn mode, which measures
and reports and stops nothing: `ops_worker machine_update worker_caps off` is the switch, as `worker_fence off` is the
fence's, and enforce waits on a week of warn data and the owner's go.

**Fixes, by state** (a fix is "merged" only when its PR has merged; everything else is in progress):

- Merged: standing-agent shell guard refuses the w5452 bypass forms (w5504, #1150); standing agents' git ignores repo-config
  programs (w5514, #1152); root-owned releases and an activation that verifies commit, clean tree and path (w5505, #1149);
  a machine's session report sets only run state (w5515, #1155); machine updates install exactly the verified commit
  (w5516, #1161).
- In progress, PR open: label Low only the root folders workers write (w5539, #1166); fenced workers signal only their own
  processes, and the Linux lock refuses the systemd user bus (w5562, #1168); the evidence check runs only a
  `pr_evidence.py` workers cannot have written (w5542, #1171); no process the portal starts can read the vault key
  (w5506, #1154).
- Players the daemon starts run fenced on Linux and macOS (w5564, below).
- In progress, no PR yet: workers cannot read the secrets and daemon folders on any OS (w5546); the fence fails closed with a
  portal alert (w5555); the gh-config and Keychain read deny (w5548). Until they land, treat every item in the "does not
  cover" column as open.

## Players the daemon starts (w5564, w5451 item 33)

A timed run's player (`machine/timedRunner.ts`, `leg()`) is a file in a folder fenced workers write (`players/slotK-n/player`,
`timing/builds`), and the daemon starts it. Before w5564 it ran as the daemon's plain child, so a swapped player wrote
anywhere the user could. Now `machine/playerFence.ts` wraps it on Linux and macOS, whatever the worker fence setting:

- **Writable**: the leg's run folder, the player's own build folder, the game's data root (`FF_GAME_DATA_DIR`, saves) and the
  player home (`FF_PLAYER_HOME`), each only if it lies inside the worker root, is not the root itself and is not under
  `daemon` or `secrets` (`playerWritable`). Nothing else: not `/tmp`, not the home folder, not other slots or sandboxes.
- **Linux**: `ff-landlock.py --rw /dev --rw /proc --rw <each>` (files only; the network is untouched, so pair runs work).
  `/dev` stays writable for the GPU and `/dev/shm` (tmpfs, gone at reboot).
- **macOS**: `sandbox-exec -p` with `(allow default) (deny file-write*)`, then the device nodes, the user's Darwin temp and
  cache folders (`getconf DARWIN_USER_TEMP_DIR`/`DARWIN_USER_CACHE_DIR`) and each writable folder.
  It also has `(deny user-preference-write)` (`PREF_RULES`, w8111): Unity's PlayerPrefs are CFPreferences, written by
  cfprefsd outside the player, so the file deny alone let a fenced player of w5605 on m3 change the person's
  `~/Library/Preferences/com.Never-Games.finalfactory.plist` (2508 to 2509 bytes), and `CFFIXED_USER_HOME` did not move it
  (no plist appeared in the run's home). With the file deny the rule refuses those writes; reads stay open (measured for
  the worker fence on m5, w5659, "Preferences through cfprefsd" below).
- **Fails closed**: the fence is probed once (a no-op inside it, `fenceProbe.ts`); if the wrapper is missing or the no-op
  fails, every leg is refused with the reason and no player starts. Windows players are unchanged (Low integrity comes
  from the folder labels, w5539). `launch.txt` in each leg's folder names the fence it ran under.
- **Measured on biscuit, 2026-11-25** (Linux, 1280x720 under Xvfb, w1440 life save, 2 interleaved rounds per side, both
  sides already under the worker's Landlock, so the delta is the player's own layer): fenced 117.1 and 109.5 fps, unfenced
  113.1 and 117.1 fps; frame average 8.54/9.13 ms against 8.83/8.53 ms. The spread between rounds of one side (7.6 fps)
  is wider than the gap between the sides (1.9 fps): no cost seen. The save loaded in every leg. A write to `/tmp` (which the
  worker shell itself could write), the home folder, `ffw/tmp`, `ffw/sandboxes/slot1` and another player slot was refused.
- The player writes `.ff-local-automation-status.json` (and `.tmp<guid>` copies) beside its own exe on every leg. w5574's
  per-leg check (`buildProblem`) refused any file that is not the build's, so every leg after the first was refused; the
  runner now drops those status files before the check (`dropPlayerStatus`), and any other extra file is still refused.
- Pair runs' players are started by workers (`player_slots.py launch`), so they already run inside the worker's fence;
  the daemon starts no pair player (`server/pairRuns.ts` spawns nothing).
- **A pre-w5297 player** (0.50 and older) never reads `FF_GAME_DATA_DIR` and writes the owner's own data folder, which is
  Medium on Windows, so a Low worker cannot run it (w5944, w5966, w6002). Each Windows daemon measures the level its sandbox
  agents run at (`machine/agentIntegrity.ts`: `whoami.exe /groups` in the agent Git bash with the Low fence on, from the
  daemon with it off) and sends it with its fence (`agentIntegrity`, in the daemon log as "sandbox agents measured at").
  Such a pair run goes on Windows only where Medium or above was measured: never by the fence setting, and never where
  nothing was measured (`shared/capacity.ts` `legacyUnfitWhy`, enforced at `request_pair`, placement and `start_agent`, w6003).
  With every Windows computer fenced, none fits, and `request_pair` says so and files nothing.
- **Decided per commit** (w6189). Game PR #4357 (merge `6fcc274a`, on pre-1.0 since 2026-11-26) backported
  `FF_GAME_DATA_DIR` to the 0.50 line, so a pre-1.0 commit is not by itself a pre-w5297 player: w6122 ran 5 of 5 MP
  scenarios of one at Low integrity on lothdesktop. When a pair run's words or `legacy_data` would mark it, `request_pair`
  reads `Assets/Scripts/FFCore/GameData/GameDataPaths.cs` at its `commit` (or its published player's) through GitHub
  (`server/gameDataDir.ts`): a file that reads the variable (the `"FF_GAME_DATA_DIR"` literal and an environment read) clears
  the mark, the pair says why (`WorkPair.dataDirChecked`), and its legs go where any game pair goes, Low-integrity Windows
  sandboxes included. The file decides rather than "is #4357's merge an ancestor", since a branch that carries the backport
  without that merge (a cherry-pick, or #4357's own head `48f1fbab`, the commit w6122 ran) builds the same player. It fails
  closed: no commit given, a commit GitHub does not know, a failed read, or a file without the read keeps the mark, with that
  reason added to it, so the refusal says which. `start_agent` makes the same check for a marked pair run that has a commit
  (one filed before w6189, or by hand) and clears the mark on the request before its legs are checked.
  Only `commit` is read (w6235, from w6192's review of PR #1402), so `legacy_data` that names another player, a sha that
  is not `commit` or a `0.50.x.y` build ("the host runs the Steam 0.50.0.47 build"), keeps the mark and says so
  (`server/gameDataDir.ts` `otherPlayerIn`), and a verdict for another commit than the pair's clears nothing. A queued
  pair run still marked (filed before w6189, or by hand) is re-checked each minute by BlockerWatch before the queue is
  read (`Agents.recheckLegacyPairs`, at most once per 10 minutes per run and commit), so it no longer waits for a
  `start_agent` call to be placed. The run's own `what` and `brief` are read the same way (w6451, from w6442's review of
  PR #1477), since a run with no `legacy_data` is marked from them: "the host runs Steam 0.50.0.47" in the brief keeps
  the mark at all three points (`otherPlayerInWords`; start_agent and the re-check take the worker's part of a filed
  run's brief, `pairAskWords`, so FF Factory's own words and their hex session id do not count). A sha in a brief that
  is only context keeps the mark too, failing closed: pass `legacy_data` "none" when no leg runs a pre-w5297 player.
  Since w6680 every sha the run names is read, not only `commit` (`pairDataDirAt`, `pairPlayerShas`; at request_pair,
  start_agent and the minute re-check alike): w6678 ran A at the pre-1.0 tip `dc4643b4c2` and B at PR #4463's head
  `718a14689a`, its `legacy_data` named `dc4643b4c2`, and only `718a14689a` was read, so a run whose both players carry the
  backport waited for a Medium computer none had. The mark goes only when every named commit's `GameDataPaths.cs` reads
  the variable (at most 8 commits); one that lacks it, cannot be read, or answers for another commit keeps it, and so does
  any `0.50.x.y` build or Steam/installed player, except a version written in parentheses right after a sha that was read,
  "dc4643b4c2 (0.50.0.120)", which is that commit's own version (`versionOfChecked`). Only that bare shape (w6686, from
  w6682's review of PR #1543): the bracket closes right after the version ("dc4643b4c2 (0.50.0.47 installed)" keeps the
  mark), the sha sits at most three spaces before the "(", no published, installed, downloaded, Steam, release,
  shipped, live, retail or public word sits up to two words before the sha ("the published
  dc4643b4c2 (0.50.0.47)" keeps it), and "v0.50.0.47" is a version too.
  A build named without a number counts as another player too (w6458, from w6454's review of PR #1484): "the Steam
  pre-1.0 build", "installed from Steam", "the published 0.50 player", "the pre-1.0 release" (`INSTALLED_BUILD`). Its
  words are read only after the pre-1.0 or 0.50 words marked the run, and "a Steam lobby" or "the release branch" are no
  build; a false match keeps the mark, and `legacy_data` "none" is the way out. newPair joins the worker's brief to its
  own words with `PAIR_FILED_BY`, the same text `pairAskWords` cuts at.
  "Steam" followed by pre-1.0 or a short 0.50 version ("the client runs Steam 0.50") counts too (w6467, from w6463's review
  of PR #1487). A match is no other player when it is the PR's own build (up to two build nouns, then of, at, from, for
  or on the PR head or build: "a release player of the PR head") or when "release" is the build config ("debug or release",
  or "build a release player" with no pre-1.0 or 0.50 after it; `excusedBuild`). Never excused (w6469's review of PR
  #1492): Steam with a version, a match with an installed-type word in it or just before it (published, shipped, live),
  and a joining word or role before the PR head ("Steam 0.50 and clients on the PR head"). A Steam or a pre-1.0/0.50 release is never the build config either ("the
  Steam release or debug build", "a debug or pre-1.0 release": w6474's review).
  Plurals count ("Steam builds and the clients on the PR head"), and so does the version named before Steam or as
  "v0.50" or "(pre-1.0)" after it ("0.50 from Steam", "the 0.50 Steam client", "Steam v0.50"); a match holding both
  Steam and a version is never excused (w6485, from 497345e4's reviews of PR #1492). Every build pattern takes
  plurals ("the published builds", "pre-1.0 releases"), a build word, "the" or any punctuation may stand between the version
  and Steam ("0.50 build from the Steam store", "0.50-Steam", "Steam [0.50]", "Steam ver 0.50"), and "Steam’s" may take any
  apostrophe; any run of punctuation or underscores is a separator (w6488's, w6497's and w6516's reviews of PR #1499),
  and each word after it starts with a letter or digit, so a long run of punctuation still matches in linear time.
  Anything else keeps the mark.

## Long runs the daemon starts for a worker (w6367, Windows)

The nightly e2e worker starts the night and stops between check-ins, while the night runs for hours. On LothDesktop, the
nights of 2026-11-26 and 11-27 died within a second of the daemon replacing their worker's agent host for a code update
(w2625, the daemon log line "agent host 0e4d75cd: a message for FF Factory code ..."). Neither night ran its exit trap
(w6360).

The worker job (winJob.cs) has no kill-on-close, so the job itself does not kill the night. What kills it is this:

- Claude Code's Bash tool runs each command inside the kill-on-close job that Node's libuv makes for its children.
- A `nohup ... & disown` night survived that only while Git Bash could break it away.
- Since w5554 (a1db8f04) the worker caps' job allows no breakaway.

So the night ended with claude, whatever ended claude: a host swap, a usage limit, a stop to move the worker, or a
paused machine's deadline. That is why holding the swap back (option c of w6367) would not have been enough.

The route (`machine/longRuns.ts`, RPC `runs/start`, `runs/stop` and `runs/status`) leaves that fence closed. The **daemon**
starts the run, so the run is not a process of the worker's host, its claude or their jobs. It is still fenced like its
worker:

- **Low integrity**, through the Low node copy, as the players broker's players are. With no Low copy the call is refused;
  the run is never started at the daemon's Medium integrity.
- **Always a job of its own**: no breakaway, and under workerCaps `enforce` the commit and process limits (a `warn` job
  otherwise, `off` included). A keeper node joins that job (ffjob.exe says ready) before it gets "go" and starts the run
  as its child, so everything the run starts lands in the job. With no job helper, or a job that cannot be made, there is
  no run: the keeper is killed before "go".
- **A bare keeper**: the keeper starts with only the daemon's basics (SystemRoot, Path and the like), never a variable the
  worker chose, such as NODE_OPTIONS. The run's own environment reaches the keeper over stdin with "go".
- **No FF_SESSION_ID or FF_FOR_PERSON**, so the leftovers sweep and the worker's own `ff-leftovers end` leave it alone.
  `FF_LONG_RUN=<id>` names it instead. The record of each run is in `<appDir>/long-runs/<id>.json`, and the daemon log has
  "long runs: started <id> ..." and, when the keeper exits, "long runs: <id> (nightly) of <sandbox> ended: keeper pid <pid>
  exit <code>" (124 for its time limit, 143 for `runs/stop`). No sweep ends a run by `FF_LONG_RUN` yet.
- **Its exit code outlives a daemon restart** (w8185): the daemon opens `<appDir>/long-runs/<id>.exit` and hands it
  to the keeper as fd 3 (a Low-integrity keeper writes through the inherited handle), and the keeper writes its code
  there as it exits, emptying the file first. A daemon that adopted the run logs "exit N, as its exit file says"; an
  empty or unreadable file says "exit code unknown: its exit file holds no code, so its keeper most likely was ended from outside" (a kill
  skips the write). The code is the file's word, not proof: a process of the same user at the keeper's integrity can
  duplicate the keeper's handle and write the file too (review w8198, measured on BEAST). A `.exit` whose keeper
  ended while no daemon ran is logged at the next start as "ended while no daemon watched it". Both files are then
  removed (machine/longRuns.ts `readExitCode`, `adoptSurvivors`).
- **Bounded**: the keeper ends the run's whole tree (taskkill /T /F) after 20 hours and exits 124. `runs/stop {id}` ends a
  live run of the caller's own sandbox sooner: the daemon writes "stop" to that keeper's stdin, which only the daemon
  process that started it holds, so a stop never reaches a process that reused the pid (review w6379 finding 7). A run
  from before the daemon's last start can no longer be stopped this way and ends at its limit.
- **Outlives the daemon only when listed** (w7724; w7687 warned first): a daemon stop or update (Stop-FFDaemon,
  server/machineDeployWin.ts) spares a keeper only if a live `<appDir>/long-runs/lr-*.json` record names its pid. The
  record's `startedAt` must fall within 10 minutes after the keeper started, and the record must be under 21 hours old.
  - **Unlisted keepers:** an unlisted keeper and its night end with the daemon, and the stop prints
    "long runs (enforce, w7724): keeper pid(s) ... ended".
  - **Exceptions:** a keeper under 2 minutes old is always spared, since its record is written just after it starts. A
    long-runs folder that cannot be listed falls back to warn, and so does a stop whose daemon folders have no long-runs
    folder at all (review w7769).
  - **Only this install's keepers** (review w7775): the keeper names the long-runs folder it was started for, in a
    second comment right after the mark (`/*ff-runs:<folder>*/`, machine/longRuns.ts keeperScript). A stop enforces only
    on a keeper that names the long-runs folder of one of its own daemon folders. A keeper of a second FF Factory
    install on the same PC (docs/worker-install.md, "A second instance's daemon"), or one started before w7724 that
    names no folder, is spared under either rule. The stop prints "long runs (w7724): keeper pid(s) ... spared: ... they
    name no long-runs folder of this daemon".
  - **A moved daemon folder** (a deploy with previousAppDir): the install moves the `lr-*.json` records from the old
    folder into the new one once the old daemon is stopped (Move-FFKeeperRuns). The install's own stop has the old
    folder among its daemon folders, so it treats the old folder's keepers as its own. Later stops, which read the new
    folder only, find the night's record there and spare the old folder's other keepers as not their own. A migrate
    stops the old daemon with -Agents, so it has no live night to carry.
  - **The way back to warn:** edit the machine's daemon.json by hand and add `"FF_KEEPER_RULE": "warn"` to its `env`
    object, or set `FF_KEEPER_RULE=warn` in the environment of the process that runs the stop. No machine_update setting
    carries it. A worker-root update (worker.ts install or update) keeps daemon.json's env; a portal Windows machine
    deploy rewrites daemon.json without it, so set warn again after one (review w7792). An update's stop reads the daemon.json already on the machine,
    before the update writes its own, so the switch applies from the next stop after the edit. Every keeper is then
    spared, and the unlisted ones are named, as #1847 did.
  - **With -Agents** (a stop, an uninstall or a migrate), this install's keepers end, whatever the rule, and the
    same "spared" line names the rest: another install's keeper, or one that names no folder, runs on (w8185). Before
    w8185 -Agents ended every keeper on the computer, so machineDeployWin.test.ts's w605 test, which runs the real
    Stop-FFDaemon -Agents, ended LothDesktop's nightly keeper (lr-20261204T080455-116ef1) mid-run on 2026-12-04 at
    08:44Z when a worker ran that test file there. The test now starts two stranger keepers and fails if either ends.
- **Only one route**, a sandbox worker's only, at most 2 live per sandbox: `nightly` runs the game repo's
  `scripts/nightly/nightly_run.sh` in the caller's own sandbox, as a plain file there (no link out; junctions included, through
  `fs.realpathSync.native`, since the JS realpath leaves a Windows junction unresolved, review w6379 finding 6). It is allowed only for
  a session the portal marks exempt "nightly", meaning it works an open nightly-run request. The mark reaches the daemon
  with the bench priorities, which go each minute and, for a nightly-run request, also at once when its worker is linked
  (w6966: on 2026-11-29 LothDesktop's night called runs/start 16 s after its worker started, before the minute's push, and
  was refused). Nothing else a worker names is run. (A `probe` route open to any sandbox worker was dropped in review w6376; the proof on a machine belongs to the
  change that turns the route on.)
- **The env file** carries the worker's daemon token, so it must be `long-run-env-<digits>.json` directly in the caller's
  own sandbox folder: a plain file with one link (no symbolic or hard link), opened and checked through its handle. Only
  then does the daemon read it and remove that name, and drop the variables above from it. Any other path is refused with
  the same answer, whether or not it exists, and is never read or removed (review w6376 found the first version deleting
  `secrets/daemon-rpc.key`). Neither the answer nor the log says what the file held or how much.

daemon.json `longRuns` (`ops_worker machine_update long_runs off|warn|on`):

- `warn` is the default (lothsahn's lockout rule). Every check is made and the daemon logs "long runs (warn): would start
  ... ready" (or "could not now: <why>"). It then answers `started: false`, and the caller starts the run itself as before.
- `on` starts the run. Send it only with a person's go (lothsahn's lockout rule).
- `off` refuses at once. It does not end runs already live: they end at their limit or by `runs/stop`.

The game's client falls back to its old start on any refusal or error, so `warn` or `off` is the way back, with nobody at the
machine. On macOS and Linux the route refuses for now and the caller starts the run itself (only the Windows case was
measured).

Not covered: a run started this way still ends if the daemon's own job is ended. The daemon is not restarted by a worker's
host swap, so that limit does not affect the case above.

## How it works

`server/workerFence.ts`. The daemon's `runSpec` (machine/daemon.ts) adds `fence` to a sandbox agent's spec; `buildOptions`
(server/launch.ts) then gives the SDK `spawnClaudeCodeProcess: fenceSpawner(fence)`, which starts the CLI as
`/usr/bin/sandbox-exec -p <profile> <claude> ...`. sandbox-exec execs claude, so the pid the SDK kills is claude's own. The
fence holds for every process claude starts: Bash, subagents, git, gh, uv, batch Unity, `unity-slot run`. The daemon, the
agent host, its hooks and in-process FF Factory tools stay outside it (they are the text guard, which catches mistakes and is not protection; see the section above). Same user; reads, exec and the
network are unchanged. The profile is passed inline, so no file a worker could edit decides it.

The profile (`seatbeltProfile`): `(allow default)`, `(deny file-write*)`, then allow writes in:

| Where | Why (each measured on m5, 2026-11-23) |
|---|---|
| the worker root | the point |
| `/dev/null`, `/dev/tty*`, `/dev/fd/*`, ... | every shell |
| `getconf DARWIN_USER_TEMP_DIR` / `_CACHE_DIR` | system frameworks (Metal shader cache, CoreServices) write there with no setting; with `ownTemp` "on" only Apple's own names stay open in the temp one for sandbox workers ("Own temp folder only") |
| `~/.ff-factory/unity-slots`, `~/.unity-mcp` | named exceptions with no setting (docs/worker-root.md 2.7); a worker root's mailbox is `<root>/unity-slots` since w5377, so the first is left for installs without one. w5545: requests are no longer files there; the arbiter reads `<app_dir>/slot-queue`, which no worker writes (docs/unity-lifecycle.md, "Asking the daemon") |
| `/tmp/Unity-Upm-<pid>.sock` | Unity's Package Manager: "listen EPERM /tmp/Unity-Upm-<pid>.sock" |
| `/tmp/ilpp.sock-<hash>` | IL post-processing: "ILPPTrigger: Can't find file /tmp/ilpp.sock-..." |
| `/tmp/Unity-ShaderCompilerIPC-<pid>-<n>.sock`/`.lock`, `/tmp/unitypreflock` | shader compiler: "Failed to listen on local IPC stream (Name in use)", then a fatal abort |
| `/tmp/Unity-LicenseClient-*.sock`, `/tmp/.dotnet` | the licensing client's sockets, .NET mutexes and shared memory (it ignores TMPDIR); `fenceSpawner` (`server/workerFence.ts`) and `realDepsMac().launchFenced` (`machine/unity.ts`) pre-create `/private/tmp/.dotnet` and `/private/tmp/.dotnet/shm` (mode 1777, symlink-safe via `machine/dotnetShm.ts`) outside the fence so CoreCLR's `EnsureDirectoryExists` skips `mkdtemp("/tmp/.coreclr.XXXXXX")` (w11505, m3 w11812) |
| `~/Library/Logs/Unity`, `~/Library/Unity/licenses` | the licensing client's logs and entitlement cache |
| `~/Library/Caches/com.unity3d.UnityEditor` | Unity's per-user GI cache, Bee cache and `CurlRequestCache.db`: a fenced player build logged "Failed to create GICache directory at the default location" 81,224 times |

and then takes write back from `<CLAUDE_CONFIG_DIR>/projects` but the process's own conversation (`<id>.jsonl` in any
project folder and its `<id>/` folder; w5563, docs/transcript-seal.md), and from `<root>/daemon`, `<root>/secrets`,
`<root>/claude-medium` (the Medium agents' Claude folder, w5543), `<root>/cache-medium` (their uv cache, w5565),
`<root>/tools-medium` (FF Factory's final-factory-agents checkout the agent tools publish takes forward, w5597),
`<root>/tmp-medium` (Medium agents' temp folders, w5862) and
`<root>/root.json` (later rules win). The main clone
`<root>/repo` stays writable: each sandbox is a git worktree of it, and git keeps the worktree's index, objects and refs
there. With `repo` read-only (the first version of #1115), a fenced commit in a sandbox failed: "Unable to create
'.../repo/.git/worktrees/s1/index.lock': Operation not permitted" (w5333, measured on a stand-in root; the live test
in `server/workerFence.test.ts` now commits in a worktree). The harness's own text guard keeps a careless agent's tools off it, which a script file gets past. The agent's environment adds `CLAUDE_CODE_TMPDIR` (Claude Code's task output
and its `/tmp/cc-socks` messaging socket move there): an agent's own temp folder, `<root>/tmp/ffa-<id>`, on every OS
(w5616, `sessionTempEnv` in `server/cleanup.ts`), or `<root>/tmp/claude-code` for a launch without one. It also adds `DISABLE_AUTOUPDATER=1` (the updater writes `~/.local/share/claude`). uv's folders are not set by the fence: `sandboxUvEnv`
gives every sandbox agent and its editor the workers' ones (w5693, w5745; docs/worker-root.md 2.8).

Hard links follow writes (w8297): `(deny file-link)` comes with `(deny file-write*)` and every allow or deny of writes
above carries `file-link` too, so a worker can make a hard link only to a file where it may write. Seatbelt checks
`file-link` on the link's source; with `(allow default)` a worker could give a file outside the root a second name inside
it, and a process outside the fence that writes that name (a CI runner's sccache server rewriting `CACHEDIR.TAG` in the
machine compile cache) would write the file. This is defence in depth: on GitHub's macOS runner the link was refused
under the profile as it was before these rules too (measured, ci-actions `test-rust-cache-planted.sh`), so no
measurement shows a profile that let one through. Landlock refuses such a link by itself, and Windows' integrity label refuses making one,
though a Low worker can move in one a Medium process made in its folder, an open route on Windows inside the runner
port's that lothsahn accepted (within w8219's acceptance, their words of 2026-12-04 and on w8290, recorded on w8297 on 2026-12-05; docs/ffu-sandboxes.md "The compile cache"). Test: `server/w8297LinkFence.test.ts` checks the profile's rules; its live
legs run in CI on Linux, Windows and macOS (macOS in `worker-update.yml`).

## Reads: the daemon's folder, secrets and root.json are closed (w5546, every OS)

lothsahn (w5546): "workers can't read the secrets and daemon folders on any OS". The fences that refuse a worker's writes
also refuse its reads of `<root>/secrets` (and the folder that really holds the machine credential when it is elsewhere: a
Dev Drive install keeps it in the host folder, `D:\work\ffw\secrets` for root `V:\ffw` on LothDesktop; `secretsDirs`,
machine/readFence.ts, from `tokenFile`), `<root>/root.json` and the daemon's folder (its own `appDir`, and
`<root>/daemon` where that differs). What workers read or run in the daemon's folder is given back, from one list,
`FENCE_READ_ALLOW` (server/daemonReads.ts): the guard's diagnostic reads (`DAEMON_READ_ALLOW`: logs, the code in `src` and
`app`, sandboxes.json, the clean-up files, ...), the gh shim (`gh-app/bin`) and the Unity MCP status files (`unity-mcp`). Never
given back: `daemon.json`, `hosts` (other sessions' specs and environments), `gh-app/tokens.json` (every app's tokens),
`root.json` and `root-backup.json` (dropped from the guard's list too).

**`<root>/steam` is closed too** (w5639, after w5551 made it unwritable): steamcmd, its cached Steam login (the ConnectCache
in steamcmd's config), the upload `config.json`, the daemon's ffbox clone and `uploads.json`. It is every root child in
`DAEMON_ONLY_CHILDREN` (server/claudeHome.ts), read-denied on each OS from that one list: macOS `READ_DENIED_IN_ROOT`
(server/workerFence.ts), Linux `readLockArgs` (machine/writeLock.ts), Windows `noReadUpTargets` (machine/lowIntegrity.ts),
and the probe's closed paths (`daemonOnlyDirs`, machine/readFence.ts). Nothing is given back inside it. Why this locks out
nobody who needs it: the daemon runs steamcmd, the checks and the uploads itself (machine/steamUpload.ts `run`), unfenced and
at Medium, and a No-Read-Up label refuses only a lower integrity; the person's own processes are Medium or unfenced too; no
worker tool reads it (the `steam_upload` tool asks the daemon, and `urgent_release.py` stopped installing steamcmd in w5640).
The retired `steam-lobby-gate` folder, where one is left, is another child: its reads stay open, and workers no longer
write it (w11798). The read fence follows the same mode as the rest: `read-fence-off`
takes its label off (Windows) and leaves it out of new runs' rules (macOS, Linux), from the portal with nobody at the machine.
Tests: server/workerFence.test.ts "w5639", server/writeLock.test.ts (a live Landlock run on Linux CI).

A run's own GitHub App tokens file
(`gh-app/sessions/<session>/tokens.json`, w5547, docs/github-apps.md) is given back to that run only (macOS, Linux), as a folder, so its rewrite by rename stays readable.

| OS | How | Where |
|---|---|---|
| macOS | `(deny file-read-data ...)` on the closed paths, then `(allow file-read-data ...)` on the given-back ones (later rules win). Only contents: stat and realpath of a closed path still work. | `seatbeltProfile` `readRules` (server/workerFence.ts); per run `readAllowed` |
| Linux | Landlock only grants, so ff-landlock.py handles read too (`--no-read`, `--read`): it grants read on everything but the closed paths (every sibling off the chain of each closed path's parents; the parents get READ_DIR only) and the given-back ones. Symbolic links are not followed. Landlock rights are inherited down the tree, so a parent's READ_DIR reaches the closed folder: a worker can still list the names in `<root>/secrets` or `<root>/steam`, never open a file there (w5639, CI on #1237). The probe therefore opens up to three files inside each closed folder on Linux, not the folder (`readFenceProbeTargets`). | `readLockArgs` (machine/writeLock.ts), `read_grants` (machine/ff-landlock.py) |
| Windows | A Medium mandatory label with No-Read-Up, `S:(ML;OICI;NWNR;;;ME)` on folders (`S:(ML;;NWNR;;;ME)` on files), set with `SetNamedSecurityInfoW` (icacls cannot set NR); the given-back paths get an explicit `S:(ML;OICI;NW;;;ME)`, which overrides the inherited one. Set at every daemon start when `workerIntegrity` is `low` (a self-update's new `app` folder inherits NR), skipping a label already in place. Never on the system drive: a target on C:, or a junction into it, is skipped and logged. `<root>/steam` is made (empty) before the root is labelled, at start and at the read-fence switch, so a machine whose steamcmd arrives later is closed from the start (w5731); its secret files (`STEAM_SECRET_FILES`: `config.json`, `uploads.json`, `steamcmd/config/config.vdf`) each get a file NR label of their own, since an explicit Low label left on a file would win over the folder's inherited one. | `noReadUpTargets`, `labelNoReadUp` (machine/lowIntegrity.ts), `lowSetup` (machine/daemon.ts) |

Kept working through the daemon's own writes (lockout review of #1193):

- A file workers read that the daemon rewrites is written in place, never by rename: a renamed-in file is a new inode,
  which a Landlock grant does not cover, and on Windows it takes the daemon folder's No-Read-Up label. Each given-back file
  names its writer in `FENCE_FILE_WRITERS` (server/daemonReads.ts), and machine/readFenceGaps.test.ts fails on one without.
  Since w5957 (N5, from w5617's re-review of #1193) that covers `sandboxes.json` and `pause.json` too: server/durable.ts
  `inPlace` copies the previous version to `.1` (copying apart a `.1` that an older rename write left as a hard link of the
  file), then writes over the same file and fsyncs it; a torn file is healed from `.1` at the next load, as before.
  `cleanup-log.jsonl` rolls by copy and truncate. `update/job.json` and `update/result.json` stay rename-written (the update
  job is what a rewrite could break), so their folder `update` is given back whole instead.
  An in-place write is not atomic (w5968's review of #1324): a reader at the same moment can see new bytes followed by old
  ones, and a full disk or a crash partway leaves the live file torn, where a rename write left it whole. `.1` (its
  directory entry fsynced before the write starts) heals it at the next `readJsonDurable`, and the daemon reads both files
  only at start. When the `.1` copy cannot be made, the file is still written in place, without a previous version that
  time, and a warning says so: falling back to a rename would take the file's give-back away until the next start.
- A given-back file first made after the labels were set inherits the daemon folder's No-Read-Up (Windows only). On a project
  daemon's first start the portal sends `person-play.json` and `cleanup.json` within seconds of the label pass, so on's
  probe found them refused and took the fence off (LothDesktop, 2026-12-26, w11582). Now `labelMadeLater`
  (machine/lowIntegrity.ts) labels such files right before on's probe and once a minute while the mode is `on`; it touches
  only files the pass itself gives back. macOS rules go by path, so a later file is covered. Linux's probe and each new run
  grant what is there when they start, so its fence stays on; a run already going cannot read a file first made after it
  started. `machine/projectReadFence.test.ts` runs a project daemon's first start and restart on all three.
- The person-play hold (`<root>/daemon/bench.queue/person.json`, machine/personPlay.ts) and the bench queue's tickets sit in
  `<root>/daemon`, which is closed. Since w5957 (N6) the folder `<root>/daemon/bench.queue` is given back on all three fences
  (`fenceRootReadBack`, server/daemonReads.ts: a Landlock `--read`, a Seatbelt subpath allow, a Windows read-back label) and
  in the probe, and made before the fences are set, so `unity-slot run` sees a person's play in `on`. `bench.lock` beside it
  is not: it is made and removed on every exclusive turn, so a label or a Landlock grant on it would not last.
- The given-back folders the daemon makes later (`logs`, `rpc` (the daemon's call address, w5545), `unity-mcp`, `unity-slots`, `gh-app/bin`, `gh-app/sessions`) are
  made before the fences are set (`ensureReadBackDirs`), since Landlock skips a path that is not there.
- The fence never stands between the daemon and its updates: only the claude runs it starts are fenced
  (server/launch.ts `fenceSpawner`, `writeLockSpawner`); the daemon, its self-update check (machine/selfUpdate.ts
  `checkPublished`) and the update job (machine/osJob.ts) run unfenced with the daemon's own environment, and the installer
  clones and fetches anonymously. The gh-app helper is only ever in a run's environment (server/launch.ts, GIT_CONFIG_*).

**Modes, off by default** (lockout review of #1193, lothsahn's rule: "warn-only first, enforce only after measured zero
failures, keep a recovery route that needs no person"). The read fence has its own mode per machine, separate from the
write fence's keys, kept in `read-fence` in the daemon's folder (machine/readFence.ts `readFenceMode`; a missing or
unreadable file is `off`). The portal sets it live, with nobody at the machine and no restart: `machine_daemon` with action
`read-fence-off`, `read-fence-warn` or `read-fence-on` (or `POST /api/machines/<id>/daemon` `{"action":"read-fence-warn"}`).
Runs already going keep the fence they started with; the write fence never changes.

**One label pass at a time; the last switch wins** (w5980, measured on LothDesktop 2026-11-26). A first `on` on a machine
can take many minutes: setting a closed folder's label, and relabelling what inside carries a label of its own, walk
everything inside it (LothDesktop: 15:45:49 to 16:00:10 UTC; the owner's Full grants took 10 s of that). A `warn` sent at
15:52 ran beside it, opened what `on` had closed so far (15:56), and `on` finished last, leaving the daemon's folder
closed under `warn`. Now each switch's pass
(`applyReadLabelsInTurn`, machine/daemon.ts) waits for the one before, sets the mode the `read-fence` file says when it
starts, and an `on` pass stops between its steps once the file says otherwise; the next pass then sets the new mode. A
switch sent during a long pass answers only when the passes before it are done, so the portal's wait may run out: read
`daemon.log` for `the read fence is <mode>` rather than sending it again.

An `on` pass also stops inside its long steps (w6120): its label run reads the `read-fence` file before each closing
label and sets no more of them once it says otherwise (the given-back labels are always set, and the one Set under way
runs to its end, as one Set walks a folder inside Windows); a closed path refused for want of WRITE_OWNER gets no grant
and no retry once the mode changed, while a given-back one still does; and the walk inside the closed folders checks the
file every 256 paths and stops. A closed path left unlabelled that way stays open, which only ever lets a worker read
more, never less, and the next pass (the new mode's) sets everything it wants. Once a pass has seen the mode change it
stays stopped, even if the file says `on` again (`on`, `warn`, `on`): the later switch has queued a pass of its own.
`warn` and `off` passes only open, so they always run to the end. So an `off` sent during a first `on` waits only for the step
already running, not the whole label run: one Set's walk, or one `icacls /grant (OI)(CI)` of WRITE_OWNER, which also
walks the folder (its timeout is 30 minutes, `labelNoReadUp`).

The login watcher's minute tick (w5559, No-Read-Up on new Claude login files) runs in the same queue, and only while
the file says `on` when its turn comes: beside a pass it could label a login file after an `off` pass had opened it. A
tick already waiting is not queued twice. on's probe undoing its own labels (readFenceWin.ts) stays outside the queue
on purpose: it only opens, so beside any pass it leaves nothing closed that a mode does not want, and in the queue it
would wait behind a slow pass while workers are locked out. And the given-back paths get their labels
before the closed folders that hold them (`labelNoReadUp`): labelled after, `app\machine` sat closed under the
daemon folder's walk, and the gh shim's `ghApp.ts` read as missing to Low workers for minutes (15:54-15:55 UTC).

| Mode | Runs started from now on | Windows labels | Probe |
|---|---|---|---|
| `off` (default) | no read rules | any No-Read-Up label a closed path still carries (an earlier `on`, a reverted build) is replaced by plain No-Write-Up at each start and at the switch (`openNoReadUp`); a path without one is not touched | none |
| `warn` | no read rules | as `off` | yes, logged |
| `on` | the read rules, once a probe has passed | No-Read-Up set at each start and at the switch | yes; a probe that finds a path workers need refused, or cannot judge one, leaves runs without read rules until one passes |

**`on` on Linux needs the code link** (w6434, machine/readFence.ts `readFenceOnHeld`; before it, lockout re-review B4 of
#1193 refused `on` there outright). Until `<daemon>/app` is the link to `code/app` (see "Linux, a self-update" below),
`on` is held at warn and the probe logs `read fence (on): not enforced here, warn only: ... not the code link yet`. The
first daemon update that runs w6434's installer moves the folder over by itself. macOS and Linux: switching to `off` or
`warn` covers runs started afterwards only; Seatbelt and Landlock cannot be lifted from a running process, so runs already
going keep the read rules they started with until they end.

The probe (`probeReadFence`, machine/daemon.ts) runs at daemon start and at each switch, in a child of the daemon's own
under the same fence a run gets (macOS Seatbelt, Linux Landlock with the read rules): node opens each closed path (the
secrets folders, the machine token, root.json, daemon.json, gh-app/tokens.json) and each given-back one (FENCE_READ_ALLOW,
`app/machine/ghApp.ts`) read-only and closes it at once, reading no byte, and the daemon logs one line, `read fence (<mode>,
<os>) probe: a/b closed paths refused, c/d given-back paths open; ...` with what it would wrongly refuse or leave open. On
Windows the labels are what refuses (w5957, N7, machine/readFenceWin.ts `probeReadFenceWin`): in `warn` the daemon builds a
mirror in `<app_dir>/read-fence-precheck` (its own folder, which workers cannot write, so none can plant a junction there):
an empty folder or file for each label and probe target, named after the real path (`D:\work\ffw\daemon` is
`...\read-fence-precheck\D\work\ffw\daemon`), never a byte copied. It sets on the mirror the labels `on` would set on the
real paths (none on the system drive, as `on`), a Low copy of node (`lowCopy`) opens each one, and the mirror is removed. The
line is `read fence (warn, win32) probe (on a mirror of the labels on would set, in <dir>): N/N closed paths refused, M/M
given-back paths open; ...`, naming the real paths. In `on` the Low child opens the real paths once the labels are set (the
probe waits for the daemon's label setup); a path workers need refused, or a probe that could not run, takes the No-Read-Up
labels off again by itself (`openNoReadUp`) and says so, so Low workers read as in `warn` with nobody at the machine; the
mode stays `on` and the next start or switch labels and probes again. If the labels cannot come off, the line says to
switch the fence off from the portal. A worker cannot run this check itself: it is Low, and a Low process cannot set a
Medium label (error 1299, measured on LothDesktop 2026-11-26), so the test of real labels in machine/readFenceGaps.test.ts
skips at Low and runs on a Medium or elevated runner.

**The Windows CI runner cannot prove the fence** (w5957, measured at #1324's 579a7480 and 3aed8cd7): there the mirrored
`daemon.json` carried the inherited `Medium (I)(NW,NR)` label (icacls) and the test's child ran Low (`whoami /groups`), yet
the child opened it. The child holds SeBackupPrivilege **enabled** (`whoami /priv`, from the elevated runner's token), and
node opens every file with `FILE_FLAG_BACKUP_SEMANTICS` (libuv), which with that privilege skips the access check, labels
included. A Medium daemon's Low workers hold no SeBackupPrivilege (none in a fenced worker on LothDesktop, measured), so the
probe means what it says there. The real-label leg in `machine/readFenceGaps.test.ts` removes SeBackupPrivilege and
SeRestorePrivilege from its own process first (`server/winPrivileges.fixtures.ts`, as w5703's transcript-lock leg does), checks
the Low child holds neither, and so tests the labels on the runner; the daemon's own `warn` probe on each machine checks them there.

**Explicit labels inside a closed folder** (w5968's review of #1324 suspected them on the CI runner; the backup privilege
above was the cause there): a folder's label reaches only what inherits it, and a path's own explicit label wins, so a file a
High (elevated) process makes, with its explicit `S:(ML;;NW;;;HI)`, would stay readable under the folder's No-Read-Up. A
daemon that once ran elevated could leave such files. So after the labels, `relabelInside`
(machine/lowIntegrity.ts) walks the closed folders and gives every path with an explicit label at Medium or above No-Read-Up
too, keeping its level (`S:(ML;;NWNR;;;HI)`); in `off` and `warn`, after an `on`, it takes that NR off again. It never
touches the label targets themselves, the read-back folders, reparse points (it does not follow them) or the system drive.
An explicit label below Medium (w11615), other than on what `workerIntegrityAllow` names, is raised to Medium with No-Read-Up
in `on`, and `off` and `warn` leave it Medium: a Low process's file keeps its Low label when it is moved into a closed folder, where
every Low worker could otherwise read and rewrite it. The log names each one with its old label, owner and times (`was ...`).
A Medium daemon cannot relabel a High-labelled file (a guess from No-Write-Up, not measured:
keeps it out), so such a file is logged as `err 5 <path>` and `on` reports the labels not all set; the warn mirror runs the
same walk, so its probe shows it first.

Two limits of the check: a daemon folder on the system drive gets no `warn` verdict at all (the mirror would sit on C:,
which the fence never writes, so the line says "not run" and runs wait, readFenceWin.ts), so `on` cannot be checked in
advance on such a machine. And in `on` workers can start before the probe has judged the labels: the label setup opens the
gate, while the probe waits for it, a Low node copy and up to 60 s of opens, so a bad label locks workers out for that
window before the revert (as before w5957).

The revert never opens a secrets folder or a login file (w10942, readFenceWin.ts `revertLabels`): the daemon's own, and
the other installs' it closes too (a child daemon its parent's and siblings' secrets folders from fence.json, a parent
its children's). Nothing workers read is given back inside those, so they keep No-Read-Up through a revert, and the log
line names them; the daemon's folder and root.json open as before. Before, a child whose probe could not run (no Low node
copy) took its parent's labels off after the parent had set them, and the parent's own probe then read "would leave
open" for its secrets folder until the next start.

Since w5747 (from w5733's review of #1232) the probe also runs the owner-secret rules ("Owner secrets" below) as `on` adds
them for a run that holds a token: the owner paths join the closed targets and the fence (Seatbelt `readDenied` plus
`ownerSecrets`, so the Keychain mach denies and the preference-write deny; Landlock `--no-read`). A line `read fence
(<mode>): owner-secret rules would close ...` says what they close (in `warn`: what `on` would). Then tool legs run under
that same fence (`ownerToolLegs`, machine/ownerSecrets.ts): `gh api user` and `git ls-remote` of a private repository
through the GH_TOKEN credential helper, both with the machine login's token and the empty `<root>/gh-worker` gh folder,
must exit 0; on a Mac `security add-generic-password` must fail at once (a hang means a SecurityAgent dialog; a success is
deleted again outside the fence). Their line is `read fence probe, tools under the owner rules (w5747): ...`. A failed
leg, or legs not run because the daemon read no machine gh token, keeps `on` from enforcing, like a wrongly refused path.
A Keychain leg that hung or got through is held (w5752's review of #1245): the daemon records it with its code version in
`read-fence-keychain-held.json` in its own folder, and later probes skip that leg, so a dialog comes back at most once per
code version rather than at every daemon start. The skipped leg still keeps `on` from enforcing; deleting the file or a
daemon update runs it again.
The per-run wiring is `ownerRunWiring` (machine/ownerSecrets.ts), tested in server/ownerSecrets.test.ts.

Only a daemon whose hello offers
`readFenceSwitch` is sent a mode: a daemon from before w5546 took any action but `restart` as an unload, and a daemon now
refuses an action it does not know.

Limits:

- **Linux and Windows, diagnostic files** (in `on` mode): closed by w5957 (N5, above). Every given-back file is written in
  place, and `update/` is given back as a folder. A file the daemon writes anew by rename in a given-back folder (the
  update's `job.json`) stays readable: on Windows it inherits the folder's read-back label, and on Linux a folder grant
  covers what is made in it later. What remains is a writer added later that renames a given-back file: the
  `FENCE_FILE_WRITERS` test fails on a given-back file with no writer named, and checks that the two durable writers pass `inPlace`.
- **Linux, a self-update** (w6434, closed): Landlock grants by inode when a run starts, and the daemon's folder is closed
  with its children given back one by one, so a new `app` renamed into it after a run started was unreadable to that run
  (B4 of #1193: its gh helper, git credential helper, ff-pr and `unity-slot`, all `node <daemon>/app/machine/...`). Now
  the code lives in `<daemon>/code/` (`app`, `app.old`, `app.new`, `app.failed`), `<daemon>/app` is a relative link to
  `code/app` that an update never touches, and `code` is given back as a folder (server/daemonReads.ts), so what an update
  renames inside it stays readable (scripts/worker/linuxCode.ts; the installer `installDaemonLinux` and the rollback
  `swapBack` in scripts/worker/linkJob.ts). Landlock checks the file a link leads to, not the link. A real `app` folder
  (the old layout, or one a downgrade's installer put back) becomes `code/app.old` at the next update.
  `live w6434` (scripts/worker/linuxCode.test.ts) runs a locked reader across both swaps: the link keeps the new code
  readable, the old layout's swap is refused. Related, still open: `~/.gitconfig` rewritten by rename after a run started (`git config --global`, `gh auth setup-git`) is
  unreadable to that run, and git treats that as fatal; a per-run `GIT_CONFIG_GLOBAL` in a given-back folder would avoid it. Windows has the same window until the
  restarted daemon's start sets the labels again (about a minute on LothDesktop).

- **Linux**: a file made directly in one of the closed paths' parent folders after the run started (a new file straight in
  `$HOME` or the root, or one rewritten there by rename) is not readable by that run; one made below a granted sibling is.
- **Windows**: every Low worker shares one Low token, so the `gh-app/sessions` folder is readable by all of them: each file
  holds only the apps that run was given, but a worker could read another run's file on the same machine. macOS and Linux
  give each run only its own.
- **The gh shim across builds** (lockout re-review B5 of #1193): the helper skips the shim's folder (`FF_GH_APP_BIN`, else
  the folder beside `FF_GH_APP_FILE`, else `gh-app/bin` beside the helper itself, machine/ghApp.ts `ghShimSkipDir`), never
  takes a file that is one of our shims as the real gh (`isGhAppShim`), and refuses after `GH_SHIM_MAX_DEPTH` nested entries
  (`FF_GH_APP_DEPTH`). A run still gets `FF_GH_APP_FILE`, naming `gh-app/tokens.moved`, which is never written: a helper from
  before w5547 (a rollback by linkJob, a revert of #1193) then skips `gh-app/bin` and reads no token, falling back to
  `GH_TOKEN`, instead of running the shim again without end.
- **Windows, BEAST**: its `daemon` and `secrets` are real folders under `F:\ffw` (measured 2026-11-29, w7178; the
  `C:\ffw-anchor` junctions the root plan named were never made), so the fence covers them as on any root.
- **The machine's own Claude login** (w5559, lothsahn: "fenced workers can't read the machine's own Claude login anywhere,
  and keep LothDesktop's C: off limits"): its `.credentials.json` files (`~/.claude`, the legacy folder, the Medium agents'
  folder; `server/claudeHome.ts` `fencedLoginFiles`) are closed with the secrets, through the daemon's `secretsDirs`, so all
  three fences and the read probe take them. Only the files, never the folder: skills in fenced workers read other files in
  `~/.claude` by fixed path (publish-skills' `final-factory-agents-checkout`, `plugins/cache/...`), and on BEAST a Low
  worker's `~/.claude` is the legacy folder itself. The workers' own Claude folder is left out: runs start on their vault
  token and hold no machine login there. On Windows a login on the system drive is labelled only on the machines in
  `machine/readFence.ts` `LOGIN_LABEL_ON_SYSTEM_DRIVE` (BEAST, whose request allows that one label); elsewhere it is left out
  of the labels and the probe and logged at start. In `on` mode the daemon checks the login files' labels every minute and
  sets a missing one again, since a token refresh by a Medium reader (the usage probe) may write the file anew.
- Same as the write half: the guard (server/daemonReads.ts) still decides what a worker's own tools may read; the fence
  is what holds for every process the worker starts.

## The read log: what workers open outside the work folder (w6599 Windows, w7024 macOS, w7025 Linux)

lothsahn, 2026-11-27, choosing after w6599's research (r398: every Windows route that refuses reads by default and keeps Git
Bash, node, editors and players working needs a third-party driver): "Keep today's fence and add read logging only". So the
fences above stay as they are, nothing changes on any system drive, and the daemon records what workers read outside the work
folder and flags it, refusing nothing. It logs paths and the reading program only, never a file's contents or a credential.

- `machine/winReadLog.cs`, built by the .NET Framework's own `csc.exe` (w7218; Add-Type before) into `<appDir>/bin/ffreadlog-<hash>.exe` like the job helper, runs one
  real-time ETW session a machine, `ffw-readlog`, on Windows' own Kernel-Process (process start and stop) and Kernel-File
  (event 12, Create) providers. Only an elevated token may enable those two providers (w6989, below), so it runs as SYSTEM,
  in a task the installer registers (next item); a daemon that is itself elevated may still run it as its own child. A Low
  worker may do neither (measured on BEAST: "Access is denied").
- The elevated helper (lothsahn, 2026-11-29: "Run only the read-log helper elevated, as its own task, from a folder only
  admins can write"). The installer's one administrator prompt (`scripts/worker/readLogTask.ts`), the same on every Windows
  PC, makes `%ProgramData%\FFFactoryReadLog` (owner Administrators, inheritance cut: SYSTEM and Administrators full control,
  Users read and run only; ProgramData is the machine's, read from HKLM's ProfileList and the system directory's drive,
  never the environment's, which `HKCU\Environment` could point at a folder the account owns: w7033 N3; every folder above
  it must be SYSTEM's, Administrators' or TrustedInstaller's and no link, and the uninstall deletes that same folder only),
  builds the helper there as `bin\ffreadlog-<hash>.exe`, and registers the SYSTEM task
  `FFFactoryReadLog` (at boot and hourly, one instance, restarted on failure). It runs `ffreadlog --serve ffw-readlog <the
  daemon account's SID>`: a named pipe, `\\.\pipe\ffw-readlog`, local clients only, that SYSTEM, elevated Administrators
  and that account alone may open, the account only to read and write it, never to make an instance of the name; its
  Medium label keeps every Low process out (no read, write or run up). Administrators hold all rights so that a server
  an elevated administrator runs (CI's runner) can make more than one instance (w7362: Windows checks a new instance
  against the name's first); an unelevated token holds Administrators deny-only, so neither the daemon's nor a worker's
  matches it. The server makes its next instance as soon as a client connects, before it relays or refuses that client,
  so the name is never free while it runs. It says `{"event":"hello","protocol":1}` and then relays a SYSTEM `ffreadlog ffw-readlog --owner
  <SID>` child, the same line protocol the daemon speaks to its own child; `--owner` makes that child follow only
  processes of the daemon's account: the roots it is sent, the children it follows below them, and the orphans it sweeps
  at start (w7029: a live process it cannot read the owner of is left out, at seed and in the sweep alike (w7033 L5); a child
  seen only by its start event after it exited counts as its parent's account). A process may set its own token's rights
  so that SYSTEM cannot read it and so leave itself out (w7033 I2): that hides it from a warn-only log, the residual class
  below, and never lets SYSTEM watch another account. The daemon reaches it through `ffreadlog --client ffw-readlog`, which uses the pipe only
  when its owner is SYSTEM or Administrators (the pipe is made `O:BA`, so it is Administrators' whether SYSTEM or an
  elevated test makes it; anyone may make a pipe of a free name, but only they can own one so), with an
  identification-only token, and otherwise says `no-pipe` and why (a squatter by its pid and image); the daemon then runs
  its own child (`read log: running (the elevated helper, FFFactoryReadLog)` says which, and `running (its own helper:
  <why>)` the fallback). On Windows a pipe that drops is tried again in a minute, and in an hour after three drops in a row each
  within ten minutes of its start (macOS and Linux stay on the minute, with a `WARNING`, w11752); a helper that ran ten minutes before dropping starts the count again. A helper that says
  hello but not `ready` within a minute is let go and tried again (w7351, every OS).
  **Every client at once (w7351).** BEAST runs five daemons of one account (`F:\ffw` and four factories), each a client of
  the one task. The server used to relay one client at a time: from 2026-11-30 17:44Z, the first try after an unclean reboot,
  another daemon held the pipe and BEAST's own was told it was busy, and logged `off for now, EnableTraceEx2 ... access
  denied` every hour (its fallback's refusal, not the cause). A relay whose client stopped reading also waited for good. Now
  the server serves up to 8 clients at once, each with its own child and its own ETW session, `ffw-readlog-<slot>` (stopped
  by the server when that relay ends, and all of them when the server starts), and a client that does not read for a
  minute ends only its own relay. A ninth client is told `the elevated helper serves 8 clients already` (given 5 s to
  read it, two such at once; a third is closed without it, which its daemon reads as `ended before its hello`). Windows
  lets a provider be enabled in at most 8 sessions at once, and another tool may hold one, so a relay past that says
  `1450, ERROR_NO_SYSTEM_RESOURCES` and its daemon tries again. Each session sees every file open on the machine, so five
  daemons cost five sessions' work (BEAST: up to about 330,000 opens a minute each). A daemon's own child (the fallback)
  names its session `ffw-readlog-own-<8 hex of the daemon's folder>`, so daemons never stop each other's, and the server
  never stops one.
  Before w7351 every child had the one name `ffw-readlog`, and a child that ended stopped the session by name under the
  next one, which then ran with no session at all (BEAST, 2026-12-01: a child relaying, and no `ffw-readlog` session in
  `logman query -ets`); a child whose session ends under it now says so and exits, and its daemon tries again. A taken
  pipe (`stayed busy`, `did not answer in 10 s`, `ended before its hello`, `serves 8 clients already`) is a `WARNING` that
  leads with the pipe's trouble and is tried again every ten minutes, not hourly, until the next install or elevated update
  replaces a helper from before w7351. Workers can neither change nor start the task (a SYSTEM task
  whose own rights let only SYSTEM and Administrators change or run it, an admin-only folder), and the daemon only reads what
  it serves; nothing is written outside the folder but the task.
- The folder has no moment in which another user may write it (w7008's review): a new one is made with its rights on, and
  one already there must be Administrators' or SYSTEM's and no link before it is locked, then everything in it is checked and
  given the folder's rights (w7218: what is in it, `icacls <dir>\* /reset /T`; the folder itself is never reset, since
  `icacls <dir> /reset /T` hands it ProgramData's rights, "Users create files" included, which is how LothDesktop's folder
  came to inherit them after its build, measured). Last the folder is read back, and the step stops before the task when it
  is not admin-only: protected, owned by Administrators or SYSTEM throughout, no link, and nobody else allowed more than read
  and run (`FFW-NOTLOCKED`). Anything a non-administrator owns, or a link (ProgramData lets any user make a folder, which
  could hold a planted helper of the very name the build reuses), is refused, not trusted or deleted. The build's temp files
  (`tmp`) and the task's XML (`task.xml`, kept) are inside it, not the person's `%TEMP%`, and it is checked again after the
  build, before the task names the helper. A file with a second name (a hard link, which has its target's owner and so
  passes the owner check while a user may still write it elsewhere) is refused then too (w7029). The elevated step takes
  nothing from the person's environment that picks code. An elevated process of a split-token administrator takes the
  account's `HKCU\Environment`, which any Medium process of the account writes. So the step:
  - starts PowerShell and schtasks by their full System32 paths, the folder of the kernel32.dll Node loaded (w7044 N4);
  - gives each of them, and the build, a whole environment made from that folder alone (`stepEnv`: SystemRoot,
    PATH of System32's folders, `PSModulePath` of System32's modules, TEMP in the locked folder for the build), never its
    own. Inherited, the account's `COR_PROFILER_PATH` loaded a planted DLL into the step's PowerShell (measured on BEAST,
    w7075), and the account's `PSModulePath`, or its Documents modules when unset, handed it a fake `Add-Type`
    (measured, w7044);
  - calls .NET in its scripts (`[IO.Path]::Combine`, `[IO.DirectoryInfo]`) rather than cmdlets such as `Join-Path`.

  The step runs in the installer's protected elevated half (w7036, `scripts/worker/elevatedRun.ts`). That half is node and
  the code from an administrator-only copy whose hashes are checked (`ELEVATED_CODE`, which lists the read log's
  `readLogTask.ts`, `readLogNames.ts`, `csHelper.ts` and `winReadLog.cs`), with node's own environment allowlisted
  (`elevate-bootstrap.ps1`). So the helper's source is the checked copy, not the account's checkout. On the warn-only
  fallback (`FFW_ELEVATED_ROUTE=old`, or a copy that could not be made) it is the checkout's, as before w7036; the step's
  children still get only `stepEnv`. Every install and
  update re-makes the task in its one administrator prompt (a new helper beside the old one: an update deletes nothing); an
  unattended update asks for that prompt when the task is missing (`readLogTask missing`, the helper heal of w6913) or is not the
  installer's: a task of that name counts only when it runs as SYSTEM with its one action `<the machine's ProgramData>\FFFactoryReadLog\bin\ffreadlog-<hash>.exe`
  (w7091; any account may register a task of the name, but only an administrator one as SYSTEM), or when its folder is not
  admin-only (w7218: `readLogTask folder-not-admin-only`, a drift of its own, so a machine that was asked before is asked
  again; the read runs unelevated, since Users may read the folder). A step that fails says why in the update's log, the
  build's own words included, and the elevated command exits 4 (`READ_LOG_FAILED_EXIT`) rather than 0, with
  `read-log-task=failed` in its log: the installer counts the other steps done and says the helper FAILED (warn only), and
  `worker.ts elevated` run by hand shows it failed. The build is `csc.exe` from the Windows folder System32 is in
  (`/noconfig`, System and System.Core, as Add-Type gave it), not Add-Type: in an administrator's process Add-Type's
  compiler makes its temp folder with a High mandatory label (.NET's CodeDom `TempFiles`), which BEAST's elevated OpenSSH
  session refused, "A required privilege is not held by the client" (w7218; sourced from the reference source, the ssh
  token's own label not yet read). The exe names hash the source alone, so the helpers already built stay current. An
  uninstall removes the task and the folder. One a PC: a second
  instance (a firewall suffix) leaves it to the main one.
  What stays open (warn only, so it refuses nothing either way): a Medium process of the daemon's account (a person's, or an
  agent's tool not lowered) may open the pipe as one more client (since w7351 every client is served, so it no longer keeps the
  daemon out unless it takes all 8 places), and so feed its own lines to a child of its own, or
  while the task is down make the daemon fall back to its own child, which is refused the kernel providers and logs `off for
  now`; it cannot serve the name as SYSTEM or Administrators, so it never passes as the helper. A Low process cannot open
  the pipe, but while the task is down (between its restarts, or before it first runs) it may make a pipe of the free name
  itself (w7029 N2): the client then refuses it, names its pid and image in the running line, and the daemon falls back as
  above, so the read log goes off loudly, never quietly fed. The steps file the installer hands its elevated half is
  checked against its hash, field by field (w7032).
- It follows every process below a live agent host (the daemon sends the hosts every 15 s; the host's own opens are not
  counted) and reports each file one of them opens outside the allowlist, `readAllowWin` in `machine/readLog.ts`. An open is
  what Kernel-File sees: a stat, a directory listing and an open for writing count as well as a read.
- A worker's tool whose shell exited, or one that ran on through a daemon restart, has no living host above it. At start the
  helper therefore also follows a Low process with no tracked parent, but only one that is a worker's: its environment
  carries FF_SESSION_ID (read from the process as `machine/leftovers.ts` does), or it runs a program from the work folder (a
  Git Bash tool shows no environment, w1575). Low alone is not enough: a person's Firefox, Slack, Discord, Signal, Spotify
  and Steam run Low processes too (found by w6715's review on BEAST), and their paths stay out of the log.
- Windows hands a dead process's pid out again, and a process keeps naming its dead parent's pid (61 of BEAST's 132
  processes did, Discord, Slack and Firefox among them, w6723's review). And ETW may lose a stop event, so a followed pid's
  entry can outlive its process while Windows gives the pid to a person's (w6728's review). So no pid is trusted on its own
  anywhere in the helper; every followed process is known by its pid and its creation time:
  - a root: the daemon sends each host as `<pid>:<startedAt>`, the start time its host record gives, and the helper takes
    the pid only if its process started within the daemon's own window of that time (90 s before to 5 s after, as
    `machine/hostWatch.ts` checks a host). Else it says `root-refused`, logged as `read log: agent host <pid> not followed`.
    A host that exits is dropped at its stop event and is never taken back under a reused pid. A read names its host by both
    numbers, so a reused host pid never names another session;
  - an event (an open, or a followed process's start of a child) counts only if it is the process's own: stamped by the
    session's clock within the process's span, from its start event (or the moment it was found running) to its own stop
    event. Before that stop, a running process with the entry's creation time on the pid makes it so. A pid with no running
    process, or another one, is never trusted on its own (w6734's review: ETW may lose a stop event, count a loss late, or
    deliver its per-CPU buffers out of order): the event waits for the process's own stop, matched by the creation time the
    stop event carries, and counts only if stamped before it. A stop of another process on the pid (the followed one's stop
    lost, the pid given out again) drops the entry and what waited. The session delivers about a second late, so a short tool
    has always exited by the time its opens are handled; that wait is what lets them through (w6599's CI);
  - a child (at its start event, and in the walk when a root is named): followed only when its creation time is at or after
    its parent's, and the start is its parent's own as above. At a start event the time comes from the event alone: one
    without it is not followed, since the process on the pid now may be a later holder's;
  - an insert after the walk's checks: each process is checked again under the lock it is inserted under, so one whose stop
    was handled between its check and its insert is not inserted (no stop event would ever remove it);
  - a Low orphan: its creation time is read before and after its checks and must be the same, and a person's process is
    remembered as not a worker's by pid and creation time, so a worker's process given the pid later is looked at afresh;
  - every minute, each followed pid whose process is gone or has another creation time is dropped, with what waited, at the
    second check that finds it so (its stop may still be on its way at the first).

  `ffreadlog --selftest` runs these rules against a made-up process table (a lost stop then a reused pid, a short tool whose
  opens are handled after it exited, a stop handled before a late open, a later holder's stop in place of the tool's, a
  process exiting between its check and its insert, a start event without its creation time); the
  Windows CI job runs it. A host that dies leaves its descendants followed (its orphaned tools are a worker's still, each
  checked by its own creation time) until they exit; the daemon keeps the host's name a day for their reads.
- Each report goes to `<appDir>/logs/read-log-<UTC date>.jsonl` (`t`, `session`, `sandbox`, `pid`, `image`, `path`; at most
  50 MB a day, kept 14 days) and, once a day per worker and folder (a path's first three parts), to daemon.log as
  `read log: <session> (<sandbox>): <program> read <path>, outside the work folder and not on the allowlist (warn only:
  nothing was refused)`, at most 300 such lines a day. Its first minute says how many file opens it saw, so a session that
  sees nothing shows. Past the 300 lines only a count goes on (`read log: <n> more reads outside the work folder on <date>`).
- Reads past the helper's cap (600 new paths a minute) are counted, not lost (w7351; BEAST lost 57,976 in ten minutes on
  2026-11-30): each minute the helper says one `over` line per root, program and folder, with its count and one sample path,
  and the daemon writes it to the same file as `{"t", "session", "sandbox", "image", "over": {"dir", "n", "sample"}}`;
  daemon.log says only how many (`read log: <n> reads past the helper's minute cap, counted by folder in <file>`). Past 300
  folders a minute only the count in the stat line grows.
- An orphan (a worker's tool whose host has exited, root 0) is named by its own `FF_SESSION_ID` when its environment
  carries one (w7351: BEAST had 1,416 `a Low worker process` lines with no session on 2026-11-30), and its children by
  the same; the sandbox is the one that session's host had, while the daemon still knows it. A value that is not a session
  id (letters, digits, `.`, `_` and `-`, at most 64) names nobody, and a process below a live host is always named by its
  host, never by its environment.
- The allowlist: the work folder; `%SystemRoot%`, `%ProgramFiles%`, `%ProgramFiles(x86)%` and `%ProgramData%` (lothsahn's
  w6599 answer kept ProgramData readable); every drive's root and the folders above the work folder, as paths only. Each
  entry carries its reason in the code. From LothDesktop's tally (report r411), lothsahn on 2026-12-01: "Allow r411's (a)
  list in w6599's fence, nothing more", so it also holds: Unity's per-user caches (`%LOCALAPPDATA%\Unity`,
  `AppData\LocalLow\Unity`, `.mono`); `.terminfo`; `C:\Users\Default` and `C:\Users\Public`; `C:\Users`, the INetCache and
  INetCookies folders and every folder on PATH (and, for a PATH folder that is a link or junction, its real folder: BEAST's
  `C:\nvm4w\nodejs` is nvm's junction to `AppData\Local\nvm\v23.7.0`, w7410), each the folder alone; and, when the daemon's folder is outside the work
  folder (LothDesktop's `D:\work\ffw\daemon`), its `gh-app\bin`, `src`, `app`, `logs`, `python-*` and `node*`. Two more are
  decided in the daemon, not the helper (`readAllowedFor`): a program lookup in a PATH folder (`<dir>\<name>` with a PATHEXT
  extension or `.lnk`, git's bare `<dir>\.exe`, and msys's `<dir>.exe`/`<dir>.lnk`; a file without one stays flagged, since a lookup cannot be told
  from a read by its path), and a run's own `gh-app\sessions\<its session>` (another session's stays flagged). The rest of
  the profile (`.ssh`, `.netrc`, `.claude`, `.gitconfig`, AppData), the daemon's `gh-app`, `hosts`, `secrets` and
  `daemon.json`, and git's walk up above the daemon's folder (a harness fix, w7343) stay flagged. A new entry comes by a harness PR with its reason (lothsahn: "Workers should have to justify allowlists for files or folders
  they can access--then have those added to the harness as needed"), never granted ad hoc.
- daemon.json `readLog`: `warn` (unset: the default) or `off`, which starts no session and stops one an earlier daemon left
  behind (with the elevated helper, the daemon then never opens its pipe, and the helper starts no session without a client);
  the way back with nobody at the machine is `ops_worker machine_update read_log off`, or the installer's
  `--read-log` / `-ReadLog`. A helper that cannot start (no rights, no compiler) logs `read log: off for now, <why>` and is
  tried again hourly.
- Measured on LothDesktop (w6989, 2026-11-28 09:12Z to 11-29 14:55Z): it never ran there. Every try logged
  `EnableTraceEx2 failed: access denied (5)`: the session started (StartTrace passed), and enabling the kernel providers was
  refused, which is their own access list against the daemon's unelevated token (the logon task runs at `LeastPrivilege`),
  not group membership as the old message said. The message now names the provider that refused. BEAST was the same (w6990:
  43 of 44 tries denied; one `4201`, the instance gone before its providers were enabled, which a test sharing the live
  session's name may have caused, a guess: tests now use their own). The elevated helper above is the fix.
- macOS and Linux are below (w7024, w7025).

### The read log on macOS (w7024)

The same log on every Mac, with Endpoint Security as its source: Apple's `/usr/bin/eslogger`, which only root may run and
which needs Full Disk Access (eslogger(1)). So, as on Windows, only a small helper runs as root, and the daemon reads it.

- `machine/macReadLog.c` is the helper. The installer's one administrator step (`scripts/worker/readLogDaemon.ts`, sudo
  with the person's own password, the same on every Mac) builds it into `/Library/Application Support/FFFactoryReadLog`:
  - That folder is root:wheel 0755. Before anything is written, every folder above it, and `/Library/LaunchDaemons`, must be
    root's, no link, and writable by nobody else. A file in it that is another account's, a link, a hard link, or writable
    by others (other than the socket) stops the step.
  - The helper is rebuilt on every run, never reused. Its source is written into the folder's own `tmp` (0700) from the
    script sudo reads on stdin (never a command line, which sudo logs), and its SHA-256 is checked.
  - It is compiled only by the Command Line Tools' clang, with the environment emptied. `/Library/Developer` and every file
    of the tools must be root's alone; `/Applications` is the admin group's to write (775, measured on m5), so Xcode's
    toolchain is never used.
  - The helper runs its selftest and is moved to `bin/ffreadlog-<hash>`.
  - The plist is written in that `tmp`, checked by plutil, and moved into `/Library/LaunchDaemons` as root's 0644. Then
    `launchctl bootstrap system` starts `com.finalfactory.readlog`, which runs
    `ffreadlog --serve <socket> <daemon uid> <daemon label>` (the label is the daemon's LaunchAgent, `com.fffactory.daemon`).
  - The uninstall (`--remove`) boots it out and deletes the plist and the folder.
  - The step runs at install, and at an update that has a terminal. An update with no terminal only says the command:
    `node <appDir>/src/scripts/worker/worker.ts read-log-helper --root <root>`.
- The socket is `run/ffw-readlog.sock` in that folder. It is mode 0666, but the helper serves the daemon process alone
  (review w7103 F1, F3): a peer is served only when
  - its uid (getpeereid) and its audit token's effective uid (`LOCAL_PEERTOKEN`) are the daemon's;
  - its pid is the pid launchd gives for the daemon's job (`launchctl print gui/<uid>/<label>`, else `user/<uid>/<label>`,
    run with an emptied environment, cached for 10 seconds);
  - its pid version matches that live process's audit token (`task_info(TASK_AUDIT_TOKEN)`), so a reused pid is refused;
  - and it is not sandboxed (`sandbox_check_by_audit_token`).
  A worker of the same account is therefore refused even unfenced: it is never the daemon's job. One client is served at
  a time. A refused peer is told `{"event":"refused"}` and closed; the refusal goes to `helper.log` at most once a minute
  (with a count of the rest), and `helper.log` is cut back once it passes 1 MB (F2). The daemon logs a refusal, or a
  close before the hello, as a WARNING and tries again in a minute, as it does every other failure of the socket (no
  helper, no answer in 10 s, a drop, another protocol; w11752), writing the same reason once an hour. A write to the daemon that fails or times out closes
  it and stops eslogger, so no half line is ever followed by more (F4). `ffreadlog --daemon-pid <uid> <label>` prints the
  pid the helper would take, for a check by anyone. A fenced worker's Seatbelt profile also denies a connect to the
  socket (`READ_LOG_SOCKET_RULES`). The daemon trusts the socket only when it is root's and every folder up to `/` is
  root's and writable by nobody else (`macSocketTrust`).
- The helper starts eslogger (`fork exec exit open`) only while the daemon is connected, and stops it when the daemon goes.
  It starts it with responsibility disclaimed, so the Full Disk Access grant goes to `/usr/bin/eslogger` itself, which only
  a person gives: System Settings > Privacy & Security > Full Disk Access. Until then the daemon logs `eslogger ended ...
  needs Full Disk Access` each hour, and nothing else changes.
- What it follows is the Windows rule, by pid and start time:
  - each live agent host the daemon names, and every fork below it with the same real and effective uid;
  - an exec to another uid drops the process, and so does an exit;
  - at the first roots, orphaned workers (sandboxed, same uid, with `FF_SESSION_ID` or an image under the work folder) and
    the children of each host.
  Every open outside `readAllowMac` goes to `<appDir>/logs/read-log-<date>.jsonl` and daemon.log with the same caps as
  on Windows: the path and the program, never contents. Lost events (eslogger's `global_seq_num` gaps) are counted in the
  minute line.
- `readAllowMac` covers:
  - the work folder;
  - `/System/Library`, `/System/Applications`, `/System/Cryptexes`, `/System/iOSSupport` and `/System/DriverKit`;
  - `/usr`, `/bin`, `/sbin`, `/Library`, `/Applications`, `/opt/homebrew`, `/usr/local` and `/dev`;
  - `/private/etc`, the timezone database, `/private/var/select` and `/private/var/run`;
  - as paths only: `/`, `/Users`, `/Volumes`, the `/System/Volumes/Data` chain, and the folders above the work folder.
  Each entry carries its reason in the code. Homes, `/Users/Shared`, `/private/tmp` and `/private/var/folders` are not on
  it.
- The way back with nobody at the machine: daemon.json `readLog` `off`, set by `ops_worker machine_update read_log off`
  or the installer's `--read-log off`. The daemon then never connects, and the helper runs no Endpoint Security client.
- Open points, until the first root run on m5 and m3:
  - eslogger's JSON keys are taken from its documented schema, not yet from a root run;
  - the disclaimed spawn is unverified;
  - eslogger's CPU cost is unmeasured;
  - an `open` event counts any open, writes too;
  - a person's own unsandboxed process of the daemon's uid could take the one client place, which stops the log (it
    refuses nothing, so no harm beyond that);
  - the step runs the installed daemon's own code as root, the same trust as the installer itself.
- Linux is a later stage.

**Several daemons of one account (w7367).** One account can run several daemons (`com.fffactory.daemon`, `.light-tree`,
`.lens-scout`), and the helper's peer check binds each helper to one daemon's launchd job. So each daemon gets its own
helper instance, named from its service (`readLogInstance`, `machine/readLogNames.ts`). The main service keeps today's
names: label `com.finalfactory.readlog`, socket `run/ffw-readlog.sock`. `com.fffactory.daemon.<x>` (`<x>` is
`[a-z0-9][a-z0-9-]{0,31}`; any other name has no instance and the install says so) gets label
`com.finalfactory.readlog.<x>`, plist `/Library/LaunchDaemons/com.finalfactory.readlog.<x>.plist` and socket
`run/ffw-readlog-<x>.sock`. The folder, its `bin/` and `helper.log` are shared; each plist names its own `bin/ffreadlog-<hash>`,
and an install keeps the builds another plist names. `remove` takes only its own plist and socket, and the folder only with
the last `com.finalfactory.readlog*.plist`. The peer check of each instance is unchanged, and no instance is a new
privileged component. The daemon reads its service from `root.json` and connects to its own instance's socket
(`ReadLog` in `machine/readLog.ts`); messages name its label. The fenced worker's profile denies the whole `run/` folder.
Windows is untouched.

### The read log on Linux (w7025)

Same records, caps, files and off switch as Windows above; only the helper differs.

- **The helper** is `machine/linuxReadLog.py` (Python's standard library only, run as `/usr/bin/python3 -I -S -B`). Root
  serves it as `ffw-readlog.service`. It puts a fanotify notification mark (`FAN_OPEN`, `FAN_OPEN_EXEC`, by file handle
  and name) on each real file system, and skips proc, sysfs, cgroup and the other pseudo ones. It also skips FUSE file
  systems: their server, which may be the account's own, answers root's open of the mount's folder and could stall the
  helper there, so reads on a FUSE mount are not logged. Each handle becomes a path by `open_by_handle_at` against a
  read-only open of the mount's folder (the kernel refuses an `O_PATH` one with EBADF), and the path is read from that
  `O_PATH` result's `/proc/self/fd` link: no file is read. It follows processes with
  the kernel's proc connector (fork, exec, uid change, exit). The daemon sends its agent hosts as `pid:start time`, and a
  host is taken only when it is the daemon's uid and started within 90 s before to 5 s after the time given. A child is
  followed only when it has the daemon's uid and did not start before its parent; children of children are followed the
  same way. An orphan left in an `ffw-agent-*.scope` is root 0, `a worker process in an agent scope`. A lost netlink
  batch (ENOBUFS) or a fanotify overflow is counted in the hourly stat line and followed by a walk of /proc. It records
  paths and process images, never contents. It blocks nothing: the group is FAN_CLASS_NOTIF, which cannot refuse an
  open.
- **The socket** is `/run/ffw-readlog/readlog.sock`. Its folder is the unit's RuntimeDirectory, root's and 0755; the
  socket is bound under umask 077 and given to the daemon's uid. The helper checks each client's peer credentials
  (SO_PEERCRED) and serves only a process that has the daemon's uid, has `no_new_privs` off and runs in a cgroup whose
  leaf is the daemon's unit (`com.fffactory.daemon.service`). The cgroup leaf is no barrier on its own: the user's
  systemd delegates its tree to the account, so any process of the account can move itself into the daemon's unit
  (w7106 L1). The barrier is `no_new_privs`, which every fenced worker has (Landlock needs it). So while the write lock
  is on (`writeLock`), no worker can open the channel or switch logging off; one that tries gets `{"event":"refused"}`
  and is closed. With the fence off, a worker is an unfenced process of the account and can do this, as it can already
  edit daemon.json or stop the daemon. The helper serves one client at a time and refuses every other while it runs
  (`{"event":"refused","why":"busy"}`, and a journal line), so even a client that passes the check cannot push the
  daemon off its socket. A daemon that restarts gets in because its old connection closes when it exits. The daemon
  logs a `WARNING` when the helper closes its socket while it runs, and when it is refused as busy. The pid in the
  peer credentials is read in `/proc` after accept. Where the kernel gives `SO_PEERPIDFD` (6.5+), the helper then
  checks through the pidfd that the connecting process still lives, so its pid was not handed to another process in
  between (w7106 L2). Where Landlock has ABI 9, the fence also denies a worker any connect under `/run/ffw-readlog`
  (`--deny-unix`; biscuit has ABI 8, so there the peer check alone holds). Node cannot read peer credentials, so the
  daemon trusts the socket only when the socket's folder and every folder above it are root's, written by nobody
  else, and not links (`socketDirProblem`). There is no own-child fallback, since fanotify needs root. Without the
  unit the daemon logs `WARNING: read log: off for now, ffw-readlog.service is not serving (...)` and tries again
  every minute, writing the same reason once an hour (w11752; the same holds for the macOS helper's socket).
- **The install** (`scripts/worker/readLogUnit.sh`, run by `readLogUnit.ts`) is part of the installer's one sudo
  prompt, and only at a terminal: an unattended update, or a run with no terminal or inside an agent, never runs
  sudo. It reports the unit as helper drift, `readLogUnit missing`, which the next install at a terminal puts right.
  The step's text goes on sudo's command line, read from this install's own code, and the helper's source goes on its
  stdin, checked against the SHA-256 given there. Every path is fixed. The design answers each finding of w7008's
  review of the Windows helper (#1658):
  - **The helper's folder.** `/usr/local/libexec/ffw-readlog` is made with `mkdir -m 0755` under parents checked to be
    root's alone, so it is never writable by anyone else, even for a moment. A folder that is already there but not
    root's alone, or that holds anything other than root's own single-link files, is refused and left as it is: never
    trusted, never deleted (F1).
  - **No reuse.** The helper is always a fresh copy, written in that folder, checked and moved into place as
    `ffreadlog-<sha>.py`; earlier copies are deleted (F1).
  - **The unit file.** Its text is written with mktemp inside `/etc/systemd/system` and moved over, so no temp folder
    another account writes is involved (F2).
  - **The unit's limits.** Capabilities are bounded to SYS_ADMIN, DAC_READ_SEARCH, SYS_PTRACE, NET_ADMIN and CHOWN, with
    `ProtectSystem=strict`, `NoNewPrivileges`, `RestrictNamespaces`, `RestrictSUIDSGID`, `ProtectKernelLogs`,
    `ProtectHostname` and only AF_UNIX and AF_NETLINK sockets. `PrivateTmp` and `ProtectHome` are left out on purpose:
    both give the helper its own view of mounts, and it resolves the paths of opens through its view.

  The uninstall removes the unit and the folder, under the same checks. Without a terminal it prints the sudo
  commands to run, chained in one line.
- **What is left (by design):** the installer's own process is the trust root at its sudo prompt, as on every OS. A
  process of the account without `no_new_privs` (a worker with the fence off, or one that escaped it, for example with
  `systemd-run --user`) can pass the peer check, since it can move into the daemon's unit. It still cannot take the
  socket from a running daemon (busy), only connect while no daemon does. That is the same reach as editing
  daemon.json. pid reuse for the roots within the 90 s window is negligible (pid_max is 4194304 on biscuit). For the
  peer check, the pidfd test above closes it on 6.5+ kernels. On older kernels a short race remains, and each try
  leaves a journal line.
- **The allowlist** is `readAllowLinux`, and each entry carries its reason in the code. On it: the work root, /usr,
  /bin, /sbin and the lib folders, /etc, /opt, /snap and its real path, the DNS stub's folder, the font cache, and `/`
  plus each folder above the work root as exact entries (the folder itself, not what is in it). Not on it: home
  folders, /tmp, /run/user and /dev/shm, since a read there is what the log is for.
- **The off switch** is daemon.json `readLog: off`, or `ops_worker machine_update read_log off` (Windows and Linux),
  or the installer's `--read-log off`. With it off, the daemon never connects, and the helper marks nothing without a
  client.
- CI's `Read log as root (Linux)` job runs the real helper and the real unit as root
  (`FF_READLOG_ROOT_TEST=1`); everywhere else those tests are skipped.

**Several daemons of one account (w7367).** The same split as on macOS: one unit per daemon, named from its service. The main
daemon keeps `ffw-readlog.service`, `RuntimeDirectory=ffw-readlog` and `/run/ffw-readlog/readlog.sock` (its ExecStart is
unchanged, with no `--socket`). `com.fffactory.daemon.<x>.service` gets `ffw-readlog-<x>.service`, `RuntimeDirectory=ffw-readlog-<x>`
and `--socket /run/ffw-readlog-<x>/readlog.sock`; `readLogUnit.sh add <uid> <unit> <sha>` derives that from the unit and
refuses a unit that is not a daemon's. `linuxReadLog.py` serves only `/run/ffw-readlog[-<x>]/readlog.sock`. The helper
folder `/usr/local/libexec/ffw-readlog` is shared: an update keeps every `ffreadlog-<sha>.py` a unit names, and
`readLogUnit.sh remove [<unit>]` removes one instance, and the folder only when no `ffw-readlog*.service` is left. The peer
check (uid, no_new_privs off, cgroup leaf equal to the unit) is unchanged. The daemon's messages name its own unit. One
limit: `--deny-unix` takes no globs, so a fenced worker's Landlock denies only `/run/ffw-readlog`, not the other daemons'
sockets; for those the helper's no_new_privs refusal is what holds.

**The ops worker is not a fenced worker** (w7015, lothsahn, 2026-11-29: "allow ops workers to always read. The C drive
... This is just for reads"). The fences and the read log here bind the sandbox workers, whose C: rules are unchanged. The
portal's ops worker, over ssh, may always read C: on every machine (listings, logs, config, scheduled tasks), and never
writes, modifies or deletes there ([ops-worker.md](ops-worker.md#c-on-every-machine-read-always-never-write-w7015)). No fence
code changed for it. Reading to diagnose needs no approval either (w7289): `ops_worker send` with `diagnose: true` opens a
read-only diagnosis job in any turn of its person's orchestrator; that changes nothing here.

## Workers do not use ssh (w7344, every OS)

lothsahn (w7344): "Only the ops worker uses ssh; workers' ssh to other machines is refused." ssh reads the person's own
`~/.ssh` (its config and every private key) wherever it runs: on LothDesktop the read log (above) counted 258 ssh.exe
reads of `C:\Users\Lothsahn\.ssh` by four worker sessions on 2026-11-30 and 72 by one on 2026-12-01 (measured, about 24
files a run), from `ssh` to another machine, a git remote over ssh and tests that fetch an ssh URL.

The switch is per machine, daemon.json `workerSsh`: `refuse`, or `off` (unset, the default and the way back). The ops
worker sets it with `machine_update worker_ssh refuse` (installer `--worker-ssh`, install.ps1 `-WorkerSsh`); the daemon
says its mode at start (`worker ssh: refuse ...`) and puts `FF_WORKER_SSH=refuse` in each run's spec
(`machine/daemon.ts runSpec`), so a session started after the change gets it, in an agent host that outlived a daemon
restart too. Under `refuse`, for every session the machine's daemon starts (sandbox and light-folder workers,
reviewers, standing agents, and the subagents and forks inside them; `server/launch.ts buildOptions`):

- **The guard refuses** (`server/workerSsh.ts checkWorkerSsh`, in `sandboxGuard`'s shell chain) a Bash, PowerShell or
  Monitor command that runs ssh, scp, sftp, slogin, sshpass, mosh, autossh, ssh-add, ssh-copy-id, ssh-keygen, plink, pscp, psftp, putty or
  kitty (any path, `ssh.exe` included; `ssh -V` alone is allowed), `tailscale ssh`, rsync over ssh (`-e`, or a
  `host:path`), PowerShell remoting over ssh (`-HostName`, `-SSHTransport`), git, git-lfs or gh with an ssh URL
  (`git@host:path`, `ssh://`, `git+ssh://`) or core.sshCommand, `gh config set git_protocol ssh`, `gh auth --git-protocol
  ssh`, `gh ssh-key`, a `git config url.<ssh base>.insteadOf`, a tool that fetches (npm, pip, cargo, curl, wget ...) with an `ssh://`,
  `sftp://` or `scp://` URL, `python -c` or `node -e` code that starts ssh, and a command that sets, clears or un-exports
  GIT_SSH, GIT_SSH_COMMAND, GIT_SSH_VARIANT or SSH_AUTH_SOCK, or empties the environment (`env -i`). Every stage of a
  pipeline is judged, past shell keywords, grouping and function heads (`do ssh`, `(ssh m5)`, `f(){ ssh m5; }`), and so
  are ssh clients run by xargs, parallel, watch, `find -exec` or Start-Process, shell payloads (`bash -c`, `powershell
  -Command`, `cmd /c`), `eval` and `Invoke-Expression` strings, `wsl <cmd>`, `-EncodedCommand`, and command substitutions
  (`$(…)`, backticks, `<(…)`), three deep (the review of w7363 found the pipeline and substitution forms passed).
  Since the review of w7365 the rule is also turned around (`bareSsh`): an ssh-client word (sshfs too) anywhere in a stage
  counts as run, wherever it stands (`$r = ssh m5`, `timeout -s TERM 30 ssh m5`, `sudo -u x ssh`, `% { ssh $_ }`,
  `Invoke-Command -ScriptBlock { ssh m5 }`, `flock /tmp/l ssh m5`), and so does one at the head of a quoted string a runner
  or shell takes (`watch "ssh m5"`, `timeout 30 bash -c "ssh m5"`). Text fed to a shell's stdin (`echo "ssh m5" | bash`,
  a heredoc into `sh`, `"…" | iex`) is judged whole, heredoc body included. Allowed: the words of a read, print, list or
  process verb (grep, rg, echo, Write-Output, which, Get-Command, `command -v`, ls, cat, sed, Get-Process, taskkill ...),
  except PowerShell code in their arguments (`Write-Output (ssh m5)`), a quoted value of an ordinary flag
  (`--title "ssh to m5"`), and git and gh, which `checkGit` judges (`-c url.<ssh base>.insteadOf=…` included).
  Commit messages and PR bodies are not judged (`withoutTextArgs`), nor a search, a `git log --grep` or an `echo` that
  only names ssh or an ssh URL. Known limits, since the guard is a seatbelt over what an agent writes: hidden spellings
  (`s\sh`, `$'ssh'`, a variable naming the program, a `case` arm) and script files are not followed; the PATH barrier
  below covers them. Three review rounds (w7363, w7365, w7372) each found new shapes, so the rule is the early message
  and the PATH barrier is the control.
- **The PATH barrier** (`ensureSshRefuse`, `sshRefusePathEnv`; w7366's proposal, made part of w7344 in round 4): the agent
  host writes `<root>/tools-medium/ssh-refuse` before the agent starts, with a refusing `ssh`, `scp` and `sftp` that print
  the route and exit 255: a POSIX sh script each, and on Windows an `ssh.cmd`, `scp.cmd` and `sftp.cmd` and an `ssh.exe`,
  `scp.exe` and `sftp.exe` beside them. The `.exe` programs are needed because CreateProcess (python's `subprocess`,
  node's `spawn` without a shell, .NET `Process.Start`, `ssh.exe` typed by name) searches PATH for `ssh.exe` and never
  tries `.cmd` (w7375's review, measured on BEAST). They are built from `REFUSE_CS` by the C# compiler of .NET Framework 4,
  which every Windows 10 and 11 carries (3.5 KB, 0.3 s on LothDesktop), and built again only when it changes. Both worker
  fences keep `tools-medium` read-only (the daemon's own shims sit beside it, `machine/pathFence.ts`). On macOS and Linux
  a fenced worker can still chmod there (Landlock has no right for a mode), so each launch mends the folder's and shims'
  modes, and the daemon puts them back while it runs (`guardShimModes`, as for its own shims). A folder that cannot be
  made starts no worker (fails closed; the way back is `machine_update worker_ssh off`). The folder goes first on every
  spelling of the agent's PATH, which PowerShell, cmd and CreateProcess search in order (measured on LothDesktop:
  `Get-Command ssh` names the shim, ahead of `System32\OpenSSH\ssh.exe`, exit 255). A login shell's profile puts
  `/usr/bin` back in front (Git Bash's `/etc/profile`; macOS `path_helper`): measured, the Bash tool's snapshot PATH on
  LothDesktop has `/usr/bin` before the inherited PATH. So `CLAUDE_ENV_FILE` (a script Claude Code runs before each Bash
  command, after the snapshot) puts the folder first again; a `CLAUDE_ENV_FILE` the agent already had runs first from it.
  Any ssh started by name, however a command spells it (`bash -xc "ssh m5"`, `& (Get-Command ssh) m5`, `watch -t "ssh
  m5"`, a script, `subprocess.run(['ssh', ...])`, rsync's own ssh, Git Bash's git with no GIT_SSH_COMMAND), runs the
  refusal (`workerSsh.test.ts`, "the PATH barrier on this OS", runs each in real bash, PowerShell, cmd, node and .NET).
  Side effect: PowerShell commands no longer get variables from SessionStart hooks' `CLAUDE_ENV_FILE` lines (Claude Code
  copies them only when every line is a plain assignment, and ours reads `$PATH`); no FF plugin writes one. Not
  measured: whether a Monitor command runs `CLAUDE_ENV_FILE` first; if it does not, its shell has the login profile's PATH
  (`/usr/bin` first in Git Bash and macOS), and only the guard's text check stands there.
- **What worker isolation adds** (w7343's `workerIsolation` `home`, on LothDesktop since 2026-12-01 06:08Z; measured there
  with `ssh -v -G`, which reads config and names the files without connecting): Git Bash's `/usr/bin/ssh` takes its home
  from HOME (Git for Windows' `db_home: env`), so a worker's finds `~/.ssh` in its own home, which has none: no keys,
  config or known_hosts of the person's. Windows' `System32\OpenSSH\ssh.exe` ignores HOME and USERPROFILE and reads the
  account's profile (`C:\Users\<person>\.ssh\known_hosts`, measured with both set to a probe folder), and OpenSSH on
  macOS and Linux takes the home from the account database (`getpwuid`), not HOME. So isolation alone stops only Git
  Bash's ssh; the barrier is what stops `ssh` by name everywhere.
- **The gap left**: these skip the barrier and, but for Git Bash's ssh under isolation, read the person's `~/.ssh`:
  - a program named by its full path (`C:\Windows\System32\OpenSSH\ssh.exe`, `/usr/bin/ssh`), or a command that
    rebuilds its own PATH;
  - a login shell started inside a command (`bash -l -c`, a `#!/bin/bash -l` script, `zsh -l` on macOS), whose profile
    puts `/usr/bin` first again (measured in Git Bash; on Debian `/etc/profile` sets PATH outright), and `command -p
    ssh`, which uses the system's default PATH (measured in Git Bash);
  - Git's own launchers named by full path (`<Git>\bin\bash.exe`, `bin\sh.exe`), which put `/usr/bin` first (w7381's
    review, measured on BEAST); the `bash` a worker's PATH finds is `usr\bin\bash.exe`, which is refused;
  - `ssh-keygen`, `ssh-add` and `ssh-keyscan` by name, which have no stub (the guard refuses them by text); none of them
    logs in to another machine.
  - git started from PowerShell or cmd (`Git\cmd\git.exe`) with GIT_SSH_COMMAND removed: its launcher puts Git's
    `/usr/bin` first for git's children, so git runs Git's own ssh, not the refusing one (measured live on LothDesktop
    on 2026-12-01 with workerSsh refuse, `V:\ffw\tools\git`: `git ls-remote ssh://m5/...` reached m5 and stopped at
    "Host key verification failed"; from Git Bash the same command printed the refusal). That ssh is Git Bash's, which
    under isolation looks for `~/.ssh` in the worker's own home, so it holds none of the person's keys: the read log
    showed no reads of `C:\Users\<person>\.ssh` after the switch (measured). An earlier note here called this case
    covered; the live check showed otherwise.

  What covers them: the guard rule, where the command it reads shows the ssh word (an `ssh.exe` at any path is a client
  word), and GIT_SSH_COMMAND for git while it stays set; nothing covers them hidden from the guard (built in a variable,
  written in a script file). Closing it needs the OS to say no (a worker account of its own without read access to the
  person's `.ssh`), which is outside w7344.
- **The worker's git never falls back to ssh** (`workerSshGitEnv`): command-scope config (GIT_CONFIG_COUNT, appended
  after the gh shim's credential entries) rewrites GitHub's ssh spellings (`git@github.com:`, `ssh://git@github.com/`,
  `git+ssh://git@github.com/`, `ssh://github.com/`) to `https://github.com/`; GIT_SSH_COMMAND is a command that prints
  the route and fails before any ssh runs (GIT_SSH_VARIANT `ssh`); GIT_SSH and SSH_AUTH_SOCK are removed. This covers
  git started by scripts and tests too, which the guard does not see.

The refusal names the route: a step on another machine goes up to the orchestrator for the ops worker (in the report, or
`hand_up_requests`), or through the portal's scoped operations (`request_pair`, `timed_run`, `publish_attachment` and
`fetch_attachment`, the ops tools); git uses an https remote (`git remote set-url origin
https://github.com/<owner>/<repo>.git`), which the gh shim's credential pushes.

**The ops worker keeps its ssh.** It runs on the portal host through `opsOptions` (`server/agents.ts`) with its own
`opsGuard`, not `buildOptions`, so neither part reaches it; its ssh targets stay checked by `noSshTargetProblem`.
Orchestrators and the dispatcher run there too and are not workers.

Known limits: a program named through a variable (`$SSH host`) or run from a script file (`bash x.sh`, a Python
script) is not followed by the guard, though git's ssh still refuses; a program a worker builds itself that opens ssh is
not caught by the guard; the read log (above) shows it. The PATH barrier (above) catches ssh by name from scripts too;
"The gap left" says what it does not catch.

## Owner secrets: gh login, ~/.ssh, browsers, the Keychain (w5548, w5553, w5560)

Before this, a fenced Mac worker read everything in the owner's home outside the root: measured on m5 (2026-11-25), a
fenced worker's `env -u GH_TOKEN gh auth status` said "Logged in to github.com account bryding (keyring)".

A live check of these paths from a fenced worker names the owner's home in full (`/Users/<owner>/.ssh`), never `~` or
`$HOME`: a worker's `HOME` is its own `<root>/home/workers/<slot>`, so `~/.config/gh` there is the worker's own gh folder,
which is open by design (measured on m3, w6347, 2026-12-03: `~/.config/gh` opened, `/Users/benryding/.config/gh` was
refused with EPERM).

- **What is closed** (machine/ownerSecrets.ts `ownerSecretPaths`, `ownerReadDenied`): the gh login's folder
  (`GH_CONFIG_DIR` or `~/.config/gh`), `~/.ssh`, every browser profile (Chrome, Edge, Brave, Chromium, Firefox, Opera,
  Arc, Vivaldi, Safari and `~/Library/Cookies`), and the login keychain (`~/Library/Keychains`; Linux
  `~/.local/share/keyrings`). They ride the read fence's own mechanism (macOS `WorkerFence.readDenied`, Linux
  `--no-read`), so they are on only when the read fence is `on` and its probe passed, and `read-fence-off` takes them off live.
- **macOS also** denies mach-lookup of `com.apple.authd` and `com.apple.SecurityServer` and denies
  `user-preference-write` (workerFence.ts `ownerSecretRules`, and `PREF_RULES` added once with w5659's `workerPrefFence`). Why both services, measured on m5 (probe 4, 2026-11-25):
  with `~/Library/Keychains` unreadable there is no default keychain, and `security add-generic-password` then has
  SecurityAgent raise a "keychain not found" dialog on the person's screen and waits for a click (its "Reset To
  Defaults" would replace their login keychain). authd alone made the write fail at once but still logged one dialog line;
  SecurityServer alone still hung; both refused the write in 2 s with no dialog, and git over HTTPS, gh, codesign,
  python, uv, node, curl, the Claude CLI and a Unity batch run (licence updated) all passed. Never ship the Keychains read
  deny without both. The preference-write deny refused `defaults write` cleanly, and Unity ran under it.
- **The gh login reaches only runs with no vault token** (w5548), and none once `machines.githubVaultOnly` is on (w11633,
  [vault.md](vault.md) 13.9): the daemon reads it with `gh auth token` outside the
  fence and gives it to such a run as `GH_TOKEN` (`machineGh`, re-read every 30 minutes). A run that holds a token gets
  `GH_CONFIG_DIR=<root>/gh-worker`, an empty folder, since gh will not start when its config folder is unreadable
  ("failed to load config ... operation not permitted", measured). Only a run with no token at all (the daemon read none)
  keeps the gh folder open, as before.
- **Git never uses the Keychain for github.com**: launch.ts `githubCredentialEnv` clears the system `osxkeychain` helper
  and sets the app helper (a traced `git credential fill` ran only ghApp.ts's helper), and the Claude CLI gets its token as
  `CLAUDE_CODE_OAUTH_TOKEN`, so neither needs the Keychain.
- **Also closed (w5749, from w5733's review)**: `~/.netrc`, `~/.git-credentials`, git's
  `$XDG_CONFIG_HOME/git/credentials` and `~/.config/git/credentials`; gh's other config folders (`~/.config/gh` when the
  daemon has `GH_CONFIG_DIR` or `XDG_CONFIG_HOME` set elsewhere: gh reads one folder, but a worker can point
  `GH_CONFIG_DIR` at any; open, as the gh folder is, to a run with no GitHub token); on Linux the flatpak browsers' homes
  (`~/.var/app/<id>`), snap Brave, and `~/.config`'s browsers when `XDG_CONFIG_HOME` points elsewhere
  (ownerSecrets.ts `ownerSecretPathsMore`, `ownerReadMore`, part of `ownerReadDenied`). They had a warn stage of their
  own first (#1248); since the enforce PR they are owner rules like the rest, so they act only in `on`, and in `warn`
  the probe's `owner-secret rules would close` line lists them. That line is the per-machine check before `on`: uv and
  curl read `~/.netrc` and git's `store` helper reads `~/.git-credentials`, so a machine whose worker tools need one is
  found in `warn`, not by a failed run.
- **Windows: none of this, and no env or wrapper route closes it** (w5749, measured on LothDesktop 2026-11-25). Every
  owner path is in the profile on the system drive, where the fence writes no label ("Never touch C: on Windows"). There
  `lowEnv` moves gh's `APPDATA` into the root, so a Low worker's gh finds no login, and the login's folder is passed
  (`GH_CONFIG_DIR`) only to a run with no token. That stops an honest worker, not one that sets the variable itself:
  - Windows' integrity rule for files is No-Write-Up only, so a Low process reads a Medium file unless the file carries a
    No-Read-Up label (sourced: Microsoft, "Mandatory Integrity Control"). A worker sandbox's agent here runs at
    `Low Mandatory Level` (`whoami /groups`, measured).
  - gh keeps the token in Windows Credential Manager, not in a file: the daemon's own Low self-test (`lowGhSelfTest`, gh
    at Low with the owner's `GH_CONFIG_DIR`) logged `gh authenticates for Low workers (... Lothsahn (keyring))` at
    2026-11-25 13:43 UTC. So a label or deny ACL on `%APPDATA%\GitHub CLI` alone would hide `hosts.yml` but not the
    token: closing the gh login also needs the token out of Credential Manager (git's Credential Manager entries too).
  - What would close it, each a change on the system drive or the person's own login, so lothsahn's or Ben's decision
    (handed up by w5749): No-Read-Up labels (or a deny ACE for Low) on `~\.ssh`, the gh folder and the browser profile
    folders, with the gh login moved out of Credential Manager; or workers as their own Windows account. Until then a Low
    worker can read them.
  - **LothDesktop's go** (lothsahn, 2026-11-25: "Yes: label those folders on C: and move gh's login out of Credential
    Manager"; "Do only that on C:. Keep a tested way back"). `OWNER_LABEL_ON_SYSTEM_DRIVE` (ownerSecrets.ts) holds
    `lothdesktop` only; on every other Windows machine nothing on the system drive is looked at. `ownerLabelTargets`
    plans No-Read-Up on the gh folder and `~\.ssh`. Warn stage first (this change): the probe's line `read fence (warn):
    owner-secret rules would label ... No-Read-Up on ...` names them, says where the gh login is (`gh auth status`: in
    Credential Manager, `(keyring)`, or in `hosts.yml`) and what stays open.
  - **Enforce stage** (daemon.ts `applyOwnerLabels`, at the start of `applyReadLabels`, each daemon start and fence-mode
    change). In `on`: `ghLoginToFile` reads the token (`gh auth token`), runs `gh auth login --with-token
    --insecure-storage` with it, and checks that `gh auth status` now says `hosts.yml` with the same token before
    `deleteGenericCreds` deletes `gh:github.com:` and `gh:github.com:<user>` from Credential Manager (`CredDeleteW`; a Low
    process can read and delete those entries, measured, so they must go). Any failed step leaves the login where it was,
    and with several accounts nothing moves. It writes `read-fence-gh-moved.json` in the daemon's app folder. Then
    `labelNoReadUp` labels the gh folder and `~\.ssh` `S:(ML;OICI;NWNR;;;ME)` with `grant: false`: the owner's folders get
    their label and no ACL change. In `off` and `warn`, the way back: `unlabelNoReadUp` sets the empty label SACL `S:` on
    each folder that carries the explicit NR label, so it inherits its parent's again, as before (measured on V:: the
    folder and the file inside lose the label). If the note is there, `ghLoginToKeyring` runs `gh auth login
    --with-token`, checks that the login is back in Credential Manager with the same token, and deletes the note. The way
    back needs nobody at the machine: set the read fence to `warn` (or `off`). To revert this code, set `warn` first and
    let the daemon start once: a build without `applyOwnerLabels` leaves the labels and the login where they are (gh
    still works from `hosts.yml`; only Low workers lose the folders).
  - **BEAST's go** (w6569; lothsahn, 2026-11-27: "File it: move BEAST's gh login out of Credential Manager, as w5749 did
    on LothDesktop"; "Write only inside F:\ffw, except for the gh login move itself"). Measured from a Low sandbox worker
    on BEAST (w5932, again by w6569): `GH_CONFIG_DIR` at an empty folder whose `hosts.yml` names bryding with no token,
    `GH_TOKEN` unset, `gh auth status` said `bryding (keyring)` and `gh api user` answered. BEAST is in
    `OWNER_LABEL_GH_ONLY`: its plan is the gh folder alone (`~\.ssh` left open as outside the go, never looked at; browsers
    never looked at). Warn stage: BEAST's fence is already `on`, so it sits in `OWNER_LABEL_WARN_ONLY`, where
    `ownerLabelMode` holds `on` at `warn` for the owner labels only: the probe line says `would label (warn only: no label
    set (held at warn on this machine ...))` and `applyOwnerLabels` runs the warn branch (the way back, a no-op with no
    label and no note). The enforce stage (w6569's second PR) moved `beast` into `OWNER_LABEL_ON_SYSTEM_DRIVE` and emptied
    `OWNER_LABEL_WARN_ONLY`: in `on` BEAST runs w5749's move on its gh folder alone. Its way back is the same:
    the read fence to `warn`, or a revert of the enforce change (BEAST back in the warn-only set runs the way back).
  - While `machines.githubVaultOnly` is off, runs with no vault token get the machine login's token as `GH_TOKEN` (`machineGh`, read by the Medium daemon from
    `hosts.yml` once moved), never the labelled folder. `lowGhSelfTest` now tests that same route at Low.
  - **Browser profiles stay open, even on LothDesktop**: Chrome and Edge grant their network service's AppContainer
    Modify on each profile's `Network` folder (measured on LothDesktop 2026-11-25: icacls shows an `S-1-15-3-1024-...`
    capability with `(M)` on `User Data\Default\Network`). An AppContainer runs at Low, so a No-Read-Up label on the
    profile would refuse the owner's own browser its cookies. Handed back to lothsahn as its own decision, with git's
    Credential Manager entries (`git:https://github.com`, bitbucket), which the go did not name either.
- **Known limits**: the person's own unfenced processes (the sandbox's Unity editor) are not fenced. `spctl -a -t exec`
  rejects Unity.app with or without the fence ("Unnotarized Developer ID"), so it is no fence check. Linux: a closed path
  in `$HOME` makes `$HOME` a parent the read lock walks, so a file rewritten there by rename after a run started is
  unreadable to that run (the same limit as above).

## The Secret Service and the agents: owner secrets over a socket (Linux, w5748)

Closing the keyring's files is not enough on Linux. A fenced run that cannot open `~/.local/share/keyrings` or `~/.ssh`
can still ask the owner's running services for what they hold, over UNIX sockets in `$XDG_RUNTIME_DIR`:

- the session bus (`bus`), and on it the Secret Service, `org.freedesktop.secrets` (GNOME keyring). The machine's gh login
  is kept there on a desktop Linux ("(keyring)"), and so are the browsers' Safe Storage keys;
- GNOME keyring's own folder (`keyring/control`, `keyring/pkcs11`);
- the ssh agents (`gcr/ssh`, `openssh_agent`, `$SSH_AUTH_SOCK`), which sign with the owner's keys;
- gpg-agent (`gnupg/S.*`).

**Measured on biscuit** (Linux 7.0.0-38, Landlock ABI 8, 2026-11-25, from inside the daemon's real worker lock):
`busctl --user status org.freedesktop.secrets` answered (w5733), the login keyring collection lists 9 items (an
object-path count; no secret was read), and all 12 of these sockets accepted a connect. `ff-landlock.py --deny-unix`
needs `LANDLOCK_ACCESS_FS_RESOLVE_UNIX`, ABI 9 (Linux 7.1): on ABI 8 it is a no-op that says so on stderr.

**The read-fence probe says it** (`probeOwnerSockets`, machine/daemon.ts; `ownerSocketPaths`, `ownerSocketProbeTargets`
in machine/ownerSecrets.ts; `SOCKET_PROBE_SCRIPT`, `sayOwnerSocketProbe` in machine/readFence.ts). In `warn` and `on`
modes on Linux, a child of the daemon's own, under the same lock and read rules a run gets, connects to each owner socket
and closes it, sending nothing (a test server sees no byte), and the daemon logs one line, as on biscuit:

    read fence (warn, linux) owner sockets: 0/12 refused (Landlock ABI 8); reachable from a fenced run: /run/user/1000/bus, ...

In `on` mode on Linux, read rules take effect only once this probe finds every owner socket refused (`readFenceEnforced`;
a probe that cannot run counts as reachable), and a run in `on` mode gets `ownerSocketDenyArgs` with its other owner
rules, so `read-fence-off` takes them off live. While a socket answers, `on` logs why and runs start without read rules
(a warn, never a lockout).

**The three ways to close it, and what each costs** (measured on biscuit unless marked):

| Option | Closes | Cost |
|---|---|---|
| Deny the sockets to fenced runs | All of them, where the kernel can: only Landlock ABI 9 | On ABI 8 nothing unprivileged can. seccomp cannot tell one socket path from another. A mount namespace to hide them is refused (`unshare -Urm true`: "write failed /proc/self/uid_map: Operation not permitted"; `kernel.apparmor_restrict_unprivileged_userns = 1`). Unsetting `DBUS_SESSION_BUS_ADDRESS` is no fence: the worker sets it back, and `systemd-run --user` reaches `$XDG_RUNTIME_DIR/systemd/private` without it. Where it works, workers lose nothing they need. With the bus pointed at nothing and `SSH_AUTH_SOCK` empty, these all passed: `gh api user` (token and an empty gh folder, as fenced runs get), `git ls-remote` over HTTPS, Node and Python HTTPS, and `claude --version`. The bus deny has shipped in `writeLockArgs` since w5562. |
| Refuse to enforce owner secrets below ABI 9 | Nothing on biscuit. It stops `on` from claiming the gh login is closed while the keyring hands it out | No worker loses anything; Linux below 7.1 keeps no read rules (the pick) |
| Move the daemon's gh login off the keyring (`gh auth login --insecure-storage`, into `~/.config/gh/hosts.yml`, which the fence closes) | The gh token only | Changes the machine's own setup (a person's step). Leaves 8 other keyring items, the ssh and gpg agents and the systemd escape open, so the route to `org.freedesktop.secrets` stays |

**The pick: deny the sockets where the kernel can, and refuse `on` where it cannot** (w5748, kept by w6443's review of
#1478). A run in `on` mode denies the bus, keyring and agent sockets (`--deny-unix`; the bus and systemd's were already
denied to every locked run since w5562), which takes effect from ABI 9. Below it `on` enforces nothing and logs `read
fence (on): not enforced here, warn only: a fenced run still reaches N owner socket(s) ...`. w6434 first lifted this so
biscuit would enforce the file rules alone; the review found that an empty claim. `systemd-run --user` starts a job
outside the lock and every read rule (w5463), from which `~/.claude/.credentials.json`, `~/.config/gh/hosts.yml` and the
daemon's secrets are one `cat` away, against lothsahn's w5559 rule ("fenced workers can't read the machine's own Claude
login anywhere"). The probe now counts systemd's folder too (`ownerSocketPaths`), so the line names that route.
lothsahn's call (w5562, 2026-11-25: "Leave it until Ubuntu's normal updates bring 7.1") holds: no upgrade by hand.

**The READ_DIR limit** (#1193's documented limit, kept): Landlock rights are inherited down the tree, and every parent on
the chain to a closed path keeps READ_DIR so its other children stay listable. That READ_DIR reaches the closed folder
too. A fenced run can list the file names in `~/.ssh`, `~/.local/share/keyrings`, `<root>/secrets` or `<root>/steam`,
and open none of them (refused). Landlock only grants, so ff-landlock.py cannot take back a right a parent's rule gives.
The names stay visible on Linux; on macOS Seatbelt's `file-read-data` deny also covers listing.

## Trial results (m5, macOS 26.4, 2026-11-23)

Measured with the generated profile unless noted:

- Refused (EPERM, "Operation not permitted"): writes in home, `~/Documents`, `~/Library/Logs`, `/Users/Shared`, `/tmp`,
  mkdir in home, append to `~/.zshrc`, the daemon's folder and its log, the main clone (in the first version only: now writable, above), secrets, root.json, a rename into
  home, a write through a symlink out of the root, a hard link of a home file into the root.
- Works: git commit, `gh api` by GH_TOKEN, `git ls-remote` through the credential helper, uv, npm, `unity-slot`.
- A whole Claude Code turn (`claude -p`, mock API) ran its Bash tool inside: write in the root OK, home and /tmp refused.
- Unity 6000.3.19f1 batchmode compile of the game: 0 `error CS`, exit 0, licence resolved. Two "attempt to write a
  readonly database" lines open the fenced log and not the unfenced one: a system framework's SQLite file outside the root
  (guess: `~/Library/Accessibility/*.sqlite`, which editors hold open), refused without effect.
- Batch player build: see the w5333 PR.

## Shell writes into the system temp folders (w6008, refused since w6050)

lothsahn (w5823): "under no circumstances should workers write outside of ffw". The OS fences refuse a write into `/tmp`, but
a shell redirect still leaves the empty file behind: w5834's hour diff of biscuit's `/tmp` (2026-11-26, 08:49-09:52 UTC) found
`/tmp/bq_head.ts`, 0 bytes, from the w5973 worker's `git show HEAD:machine/benchQueue.ts > /tmp/bq_head.ts`, which printed
Permission denied. No worker may delete it, so it stays.

**The guard refuses such a write** (w6050). The PreToolUse guard (server/guard.ts, `sandboxGuard`'s `tmpWriteEnforce`) runs
`checkSystemTempWrite` on every Bash and PowerShell command before it runs. It refuses one that writes into a system temp
folder outside the worker's own folders and names its own `$TMPDIR` (`tmpWriteMessage(..., 'refuse')`). The command does not run,
so nothing is left behind.
A Gemini worker's shell calls are all named Bash, but on Windows its shell is PowerShell: this check, the one for another worker's
temp folder and the one for Git Bash's spelling of the worker root read them as PowerShell there (w11693, `shellOf`).

`server/tmpWriteFence.ts` reads the command's text. The system temp folders are:
- `/tmp`, `/var/tmp`, `/private/tmp` and `/var/folders`, on every OS (Git Bash's `/tmp` on Windows too);
- `C:\Users\<u>\AppData\Local\Temp` and `C:\Windows\Temp` on Windows.

On Windows, Git Bash mounts `/tmp` on the temp folder of whichever session started its first shell. That folder is inside ffw
(`cygpath -w /tmp` gave `V:\ffw\tmp\ffa-93122ec3`, another session's folder, on lothdesktop). So the rule is "outside your own
folders", not "outside ffw": a write there lands in another worker's folder and is refused too.
With daemon.json `sessionGitBash` absent or `"on"` (the default) each Low session runs its own Git and its `/tmp` is its own folder (w8269,
docs/self-recovery.md "Per-agent hygiene").

These count as writes:
- a redirect: `>`, `>>`, `2>`, `&>`, `*>`;
- a write verb: tee, Tee-Object, Out-File, Set-Content, New-Item, touch, mkdir, Start-Transcript, screencapture;
- the destination of cp, Copy-Item, rsync or robocopy (`cp -T` is not `-t`), and both ends of a move;
- a delete, and `find ... -delete` on its roots;
- an in-place edit: `sed -i`, `perl -pi`;
- a git command that writes its repository (switch, commit, checkout, reset, ...) after `cd` into a temp folder, as `git -C` there is (w8269; on Windows it does not catch the shared Git Bash `/tmp` of the incident above, which only `sessionGitBash: "on"` fixes);
- `mktemp` given a folder or template there;
- an output flag: `-o` of curl and sort, `--output`, `-OutFile`, `-DestinationPath`, `-logFile`, `dd of=`, `unzip -d`,
  `tar -C` on extract, `tar -cf`, ffmpeg's output, `pip --target` or `-t`, `gh run download -D` or `--dir`, a zip or
  `7z a` archive and `7z -o`;
- git writing into such a folder: `git clone` or `git worktree add` into one, `git init`, and `git -C <dir>` with a writing
  subcommand (commit, add, checkout, fetch, and so on; not log, status or show);
- `TMPDIR=`, `TEMP=` or `TMP=` set to one, as a prefix, by `export`, or by `$env:TEMP =`;
- `[IO.File]::Write...`, `Copy`, `Move`, `Delete` and `[IO.Directory]::Create...` calls with a quoted path there.

The reader follows a `cd` there, and reads inside `bash -c` and `powershell -Command`. A heredoc's body is text, unless
the heredoc feeds a shell (`bash <<EOF`, `sudo bash`, `timeout 60 bash`, `cat <<EOF | bash`). An unquoted heredoc's
`$(...)` runs, so it is read. An unset variable after a literal folder keeps the folder known (`> /tmp/mt_$c.txt`). One
before any folder (`$X/out`) leaves nothing known, so it passes.

A path inside the install folder, the worker's own temp folder or its sandbox is never a write here, whatever variable spells
it (`$TMPDIR`, `%TEMP%` and `$env:TEMP` resolve through the worker's env, which points them inside ffw). Bare `mktemp` passes:
on Linux and Git Bash it uses `$TMPDIR`, and macOS's own, which ignores it, is shimmed to (w11505, machine/mktempShim.ts). Reads of a temp folder pass: cat, ls, grep, diff, `tar -t`, `unzip -l`, `zip -sf`, `git -C /tmp/x status`.
Like the rest of the guard, it reads text: a script, a python `open()` or an unknown variable is not seen.

**After it ran** (the w6008 warn stage, kept): a PostToolUse hook (`tmpWriteHook`, wired in server/sessions.ts) still notes
what the guard did not refuse. That happens only in `warn` mode, or for a command the guard let through because its parse
threw. The daemon log gets one line per command: `tmp write fence (w6008, warn): <session> <tool>: <path> (<how>)`.

**The recovery switch, which needs nobody at the machine:** config `tmpWriteFence`, an owner's key (`set_app_config` or the
portal's settings).
- `"on"` (unset) refuses.
- `"warn"` stops refusing, and only the after-the-run note stays.

The portal sends the mode in each worker's launch spec, so a change reaches a worker when its process next starts: at its
next turn. A daemon older than w6050 ignores the field and only warns. Three things keep a parser bug from locking a worker
out:
- a parse that throws lets the command run (`try`/`catch` around `checkSystemTempWrite` in the guard);
- the refusal names the folder to use instead, so the worker can redo the command into `$TMPDIR`;
- the fence refuses only writes into system temp folders, so every other command runs as before.

Before the switch, w6050 replayed 13 real temp writes from workers' transcripts (2026-11-12 to 11-26) and 28 everyday
commands that read a temp folder through the parser. All 13 writes were seen and none of the 28 reads was refused
(server/tmpWriteFence.test.ts, "real temp writes").

## An error in the guard itself (w11665)

Claude Code lets a tool call go ahead when its PreToolUse hook throws. So every PreToolUse hook FF Factory registers runs
inside `failClosed` (`server/failClosed.ts`): its own error refuses that call.

| session | hooks | how it hears a changed `guardErrors` |
|---|---|---|
| worker, standing worker (`server/launch.ts`) | the command guard, the standing workers' guard, the GitHub spend check, the Unity editor's queue (w11670) | its process starts again (below) |
| dispatcher and people's orchestrators (`server/agents.ts`, w11670) | the secret read guard, the old review paths, the memory guard | at its next call: they run in the portal and read the setting live |
| operations worker (`server/agents.ts`, w11670) | its one guard | at its next call, the same way |

A Gemini session (`server/agyQuery.ts`) has no hooks of its own: it runs the ones above from the same options. The portal's
one-off Claude calls (the intake's readers, the card check and the like) register none.

The refusal gives the error, says to send the call again and then in a simpler form, and names the switch below. The daemon log
(the portal's, for orchestrators and the operations worker) gets `w11665 <check> check error on <tool> (refused): <error type> <where in the code>`, never the command or the message.

**The way back, which needs nobody at the machine and no deploy:** config `guardErrors`, an owner's key (`set_app_config` or
the portal's settings).

- `"on"` (unset) refuses a call whose check broke.
- `"warn"` lets it through with the log line. What a working check refuses stays refused.

The portal sends the mode in each worker's launch spec. An idle worker started with another mode restarts before its next
message; one with background work running, or a night run, keeps its mode until that ends. A standing worker takes it at its
next run. After a restart of the portal, which mode a running worker has is not known: it restarts for `"warn"`, but one
started with `"warn"` keeps it until its process next starts. Every tool that is not
judged by a broken check, and every worker's plain message, still works, so a worker can end its turn and say what broke.

**A broken check cannot stop the change of the setting** (w11670). From an orchestrator, `set_app_config` with the key
`guardErrors`, and the `ToolSearch` that loads that tool, go ahead when a check breaks on them, with a log line. Who may change
it is still the tool's own check, and nothing else is let through. The operations worker cannot change config, so it reports.
The portal's settings page runs no hook.

- **Not the SDK's `onFailure: 'block'`:** it gives the worker no text, so no way back, and a Claude Code that does not know it
  refuses to start.
- **A hook that hangs** blocks the call at its time limit already (Claude Code's default, 600 s); `"warn"` does not change that. A Gemini session has no such limit: the call stays waiting.
- **An error the guard handles itself** (the temp write fence above, an unreadable remote) keeps its own rule.
- **The editor's queue** (`machine/editorBenchGate.ts`) keeps its time limit and its answers: a wait that runs out is its own
  "Queued" refusal, and no queue to ask (no script, no python, a failed ticket) still lets the call go, as designed.
- **Not covered:** PostToolUse hooks, which run after the call and refuse nothing, and the hooks a repository's or a plugin's
  own settings bring, which Claude Code runs itself. `scripts/promptEval.ts`, a test tool, has its own recorder.

## Own temp folder only (w11505, every OS)

lothsahn asked that a worker's temp files go in one folder, `<root>/tmp/ffa-<first 8 of its session id>`, and that a write to
any other temp folder is refused, so that the clean-up can erase that one folder. daemon.json `ownTemp` is `off` (the
default), `warn` or `on`, on every OS; `ops_worker machine_update own_temp` sets it. It is read when the daemon starts, and a
worker keeps what it was started with, except on Windows, where the label below acts at once on workers that already run. It covers agents in a sandbox; Medium agents, editors and players are not changed.

**First the files are sent there.** `TMPDIR`, `TEMP`, `TMP` and `CLAUDE_CODE_TMPDIR` name the own folder, which is what
Python, Node, cargo, .NET, Git Bash's `/tmp` and background commands use. Two programs did not follow it: macOS's
`/usr/bin/mktemp` (now a shim, `machine/mktempShim.ts`) and Unity editors on macOS (now `editorTmpdir`, which gives each its
own `tmp/editor-<sandbox>`).

**Then a write elsewhere is refused.**

| | who refuses | another worker's `ffa-*` | the system temp folder |
|---|---|---|---|
| every OS | the guard, for a shell command or a Write or Edit that names the path (`server/tmpWriteFence.ts`) | refused | refused (w6008) |
| Windows | the label of `<root>\tmp` (`machine/tempRootLock.ts`), for the worker and all it starts: nothing new right in `tmp` | the guard only ("Known gaps") | refused already: `%LOCALAPPDATA%\Temp` is Medium, workers are Low |
| macOS | Seatbelt, for the worker and all it starts | refused by the per-slot fence (`slotFence` "on") | `/tmp` was closed; `/var/folders/.../T` closes with `ownTemp` "on" |
| Linux | Landlock, for the worker and all it starts | refused by the per-slot fence (`slotFence` "on") | `/tmp` is create-only (sockets, empty lock files, and `/tmp/.dotnet` allowed; file writes refused, leaving an empty file behind); `/dev/shm` stays open (below) |

With `warn` nothing is refused: a write by path that `on` would refuse is noted to the worker and logged. What a child process
would have been refused only shows in the audit. When the OS refuses one, a hook names the right folder in the next note, so a
worker carries on without asking anybody.

**How Windows does it.** Workers run at Low, and `<root>\tmp` had a Low label, so any worker could add a name to it. With "on"
the daemon makes that label inherit-only, as it does for the sandboxes root ("The sandboxes root"): the folder itself counts as
Medium, so no Low program makes, moves or links anything right in it, while each `ffa-<id>` the daemon makes there is still Low
and its worker writes it. The daemon checks this at Low before it keeps it, and logs `own temp: on: only the daemon makes files
and folders in ...`; when the check fails it puts the old label back, logs `own temp: WARNING: NOT on`, and workers run as before.
A worker that removes its own folder cannot make it again, so the daemon does within 15 seconds. Where a project's daemon makes
its workers' folders at Low itself (`childFenceMode` "on"), or workers do not run at Low, only the guard refuses, and the daemon logs that.

**Why not a token for each worker.** The first version started claude with a write-restricted token whose restricting SID only
its own folder granted. It did tell two workers apart, but Windows gives a token with any restricting SID no credentials
(`SEC_E_NO_CREDENTIALS`, 0x8009030e), so every program on Windows' own TLS lost https: git, `curl.exe`, PowerShell (measured on
beast, 2026-12-27; `machine/tempRootLockWin.test.ts` keeps both halves tested). All workers are one Windows user at one level, so
what is left would each need a Windows account per worker or an AppContainer, which is a system change or breaks the tools.

**What stays open, and why**

| path | why |
|---|---|
| `tmp/unity` (Windows) | the sandbox editors' temp folder is shared, and a worker's batch Unity run uses it too |
| `tmp/bench-status`, `tmp/bench.queue` (Windows, and the daemon) | the bench tools' status files and timing lines when they run without a session folder or a daemon (tickets are in `daemon/bench.queue`). On Linux and macOS under `slotFence` "on", `tmp` is closed to sandbox workers except their own `ffa-<id>` and `editor-<sandbox>`, so `tmp/bench-status` and `tmp/bench.queue` are refused (measured on biscuit, w11729); sandbox workers use `tmp/ffa-<id>/bench-status` (`machine/benchQueue.ts`) |
| `tmp/editor-<own sandbox>` (macOS, Linux) | its own editor's temp files and sockets |
| build slots, player slots, compile caches, the attachment store, locks | not temp files: they are outside `tmp` and keep their own rules |
| CI runners' `_tmp`, `runner-tmp`, the daemon's `tmp-daemon` | not written by workers |
| `/var/folders/.../T/{xcrun_db*, TemporaryItems, .LINKS, com.apple.*}` and all of `.../C` (macOS) | Apple's frameworks write there whatever `TMPDIR` says |
| `/tmp`, `/dev/shm` (Linux) | `/tmp` is create-only (`machine/writeLock.ts` `--create /tmp`, `--rw-nofollow /tmp/.dotnet`): Unity's and .NET's sockets, empty lock files and `/tmp/.dotnet` are allowed, while writing content to a file in `/tmp` is refused and leaves an empty file behind (measured on biscuit, w11729). `/dev/shm` stays writable through `/dev` for POSIX semaphores and shared memory. The guard refuses a typed path; a child's own entries are counted by the audit |

**Known gaps**

- Windows: a program that already knows the path of another worker's folder can write or delete in it, or delete it whole. The guard
  refuses such a path in a shell command, a Write or an Edit; a child program that builds the path itself is not stopped, nor counted.
  What it leaves there goes with that folder in the clean-up.
- A Gemini worker gets the same fences; its hooks give no notes.
- Separate installs that are not child daemons of our main daemons (`light-tree` and `lens-scout` on BEAST and m3, `left-to-solve` on BEAST, and the audiology demo on BEAST) are Ben's own programs and are left untouched; "enforced on every computer" does not cover them (orchestrator, for lothsahn, 2026-12-27).

**The audit** (`machine/tempAudit.ts`): every hour the daemon lists the temp root and the system temp folder, read only, and
counts what is new and is not an `ffa-*` folder or an exception above. In the system folder only known programs are named; the rest is `<other>`, since it may be a person's. The first look is the baseline. New items go to the clean-up log
with the shape of their names: `portal_logs source=cleanup machine=<id>`, trigger "temp audit". It writes there when something is new, else every six hours.

**The way back**: `ops_worker machine_update own_temp=warn` (or `off`). On Windows the daemon puts the old label back as it starts, at once
for workers that run; elsewhere new workers start without it.

A Windows worker started under the first version's token (beast, 2026-12-27, 10:00Z to 10:07Z) keeps it, and its broken https,
until its claude process starts again; no update or setting changes a running token.

## Remote branch deletes: feature branches yes, master and release branches no (w6815)

lothsahn, 2026-11-28: "It should block deleting master or a release branch, but not feature branches." Until then the
sandbox guard refused every remote branch delete, so a worker that had pushed a probe or diagnostic branch handed its
deletion up and an orchestrator had to find a machine with a working gh login (w6812 found none).

- **Allowed, on every repo**: `git push <remote> --delete <branch>...`, `git push -d <remote> <branch>`,
  `git push <remote> :<branch>` (or `:refs/heads/<branch>`), and `gh api -X DELETE
  repos/<owner>/<repo>/git/refs/heads/<branch>` (also `--method DELETE`, `--method=DELETE`, `{owner}/{repo}`, a
  percent-encoded name) with no body.
- **Refused**: a name in `server/protectedBranches.ts` (`PROTECTED_BRANCHES`, the one list both routes read: master,
  main, develop, pre-1.0, Steam branch names, `release/*`, `release-*`, `urgent/*`, `hotfix/*`, `ffbox/release-*`,
  `ci/*`, version lines such as `0.16.1`, and safety copies under `backup/`, `ff-backup/`, `ff-saved/`, `rescue/`;
  the file says where each comes from), and any name that is not clearly a branch: HEAD, a tag or other ref outside
  `refs/heads/`, a variable or glob, and git's short ref names (`heads/main` is main, `tags/v1` a tag). Force pushes,
  `+refspec`, `--mirror`/`--all`/`--branches`/`--prune`, other ref rewrites through the API (PATCH, POST, protection,
  merges, rulesets, the GraphQL ref mutations), `gh release delete --cleanup-tag`, a push refspec set with
  `git -c remote.<r>.push=` and pushes to master stay refused.
- **Tags**: `git push origin --delete <name>` deletes a TAG when the remote has a tag of that name and no branch (the
  game repo's `mode2-manual-*` tags, ffu's `play`). So for a plain name the guard reads the remote first (`git ls-remote`,
  10 s at most) and lets the delete through only when the name is a branch there and nothing else. A remote it cannot
  read refuses a plain name; the full name, `git push origin --delete refs/heads/<branch>`, never reaches a tag and needs
  no read.
- **Options as git reads them**: git takes any unique prefix of a long option, so `--de`, `--dele` are `--delete` and
  `--mirr`, `--pru`, `--forc` are read as what they abbreviate. In a short cluster `-o` takes the rest as its value, so
  `-od` is a push option, not `-d` (w6817's review found each of these, and the tag hole, in the first version).
- **Audit**: each delete the guard lets through writes one line to the daemon's log before the command runs:
  `w6815 remote branch delete allowed: session=<id> sandbox=<name> route=<git push|gh api> repo=<github.com/owner/repo>
  branch=<name> sha=<40 hex|unknown>`. The sha is the one the tag check read, or read with `git ls-remote` (10 s at most,
  all the command's deletes at once); an unreadable sha is logged
  as unknown and never refuses the delete. A deleted branch can be made again at that sha from any clone that has the
  commit: `git push origin <sha>:refs/heads/<branch>`.
- **Server side**: GitHub's own rulesets refuse deleting the game repo's master, develop and pre-1.0 ("Protect master and
  develop from rewrites", "Protect pre-1.0 from rewrites", read 2026-11-28); `release/*` and the other repos' default
  branches have no such rule, so the guard is their one layer.
- **A mistaken refusal** (a feature branch matched by a pattern) is fixed with no one at a machine: any worker edits
  `server/protectedBranches.ts` and its cases in `server/branchDelete.test.ts` in its own clone of FF Factory, merges on
  green CI, and the deploy reaches the machines by itself. Meanwhile a person
  deletes it on GitHub: the ops worker's `ops_github` refuses by the same list (w11641).

Code: `checkShell` and `ghApiBranchDelete` in `server/guard.ts`, the list in `server/protectedBranches.ts`. Tests:
`server/branchDelete.test.ts`.

## rm -r over a folder holding a junction: refused on Windows (w6266 warned, w8067 refuses)

On Windows, Git Bash's `rm -rf` on a folder that holds a junction deletes the folder the junction points at, then fails on
the junction (w6252, w6264, measured). A junction made in a worker session stores its target as `\??\Global\X:\...`, which
lstat calls a plain folder; a folder entry's `isSymbolicLink()` calls it a link. The worker prompt says to delete a folder
with `rd` (w6264). The guard (`server/junctionRmWarn.ts`, from `server/guard.ts`) is the backstop:
- before a Bash command with `rm -r`, `rm -rf` or `rm --recursive` runs, it reads the folders it names (`$TMPDIR`, `$TMP`,
  `$TEMP`, `$HOME`, `~`, drive paths, relative paths after `cd`, and the string of `bash -c` / `sh -c`); other variables,
  substitutions and globs are not judged; since w8074's review also an `rm` after a shell keyword (`then`, `do`, `!`), in
  `( … )` or `{ …; }`, behind `timeout`, `nice`, `env` or `sudo` with their options, and in `eval`. Since w8083 (reviews
  w8093, w8109, w8116 and w8119) **two readings run, and a folder either names is walked**. Main's flat reading
  (`flatRmTargets`, unchanged from before w8083) cuts the command at `;`, `&&`, `||`, `&`, `|` and newlines and carries
  the folder of a `cd` through every bracket and pipe. The structured reading (`structuredRmTargets`, from
  `shellTokens`) follows the shell's structure: a `cd` inside `( … )` ends at its `)` (a `)` after a quoted word too:
  `(cd x && git commit -m "m"); rm -rf y`); a `cd` in `{ …; }` carries on; a `cd` in a pipeline stage reaches neither
  the next stage nor the next command (bash runs each stage in a subshell), and that holds at each level, so `ls | (cd
  a; rm -rf b)` is judged as `a/b`. A function's body (`f() { … }`, `f() ( … )`, `function f { … }`) runs nothing where
  it is defined, so its `cd` is dropped at its end; a later call of a function whose body ran `cd` forgets the folder.
  Outside double quotes, `$( … )`, `$(( … ))`, backquotes, `$'…'`, `<( … )`, `>( … )` and an array `name=( … )` are one
  word whole (inside double quotes only `$( … )` and backquotes are: `"tests fail =("` is text), and a `(` inside a
  word (an extglob `@(a|b)`) is text to its `)`: their `;`, `|`, `(` and `)` are not this shell's, and a `cd` inside
  them changes no folder here. A redirection (`2>/dev/null`, `> log`) is no path to rm, and an `eval` whose string runs
  `cd` forgets the folder after it. The structured reading gives up, leaving main's alone, where the structure cannot be
  read: the word `case` anywhere (its patterns end in a bare `)`, after `then`, `do` or `else` too); a bracket, quote,
  backquote, `$'…'` or substitution the line never closes (`${x:-(}`); a bracket that closes nothing or the other
  kind. Main's folders are walked first, in main's order, and the structured reading's after them (review w8124: the
  budget is shared by the whole command), and both readings run before the budget's clock starts, in time linear in
  the line (review w8132: reading a 140 KB line spent main's 200 ms; review w8146: the `eval` branch's `cd` check took
  37 s on 200,000 newlines), and a throw in the structured reading leaves
  main's alone (review w8141: 80,000 targets in an `eval` threw a RangeError that lost main's), so the guard reaches every folder main reached
  within that budget (a fuzz test checks the set, junction tests the order and a long line); the structured reading adds the
  folders bash really deletes in where main guessed wrong, and main's false refusals stay (`(cd x && git log | head);
  rm -rf y` still walks `x/y`, which bash does not delete, besides `./y`). Not read by either (the command runs,
  nothing is refused; w8074's, w8080's, w8093's, w8109's, w8116's and w8119's reviews): `eval` nested more than 3
  deep; an `rm` inside `$( … )`, backquotes, `<( … )`, `>( … )` or `name=( … )`; an `rm` after `xargs`; a `bash -c`
  nested inside another one's double quotes (`\"`: the word splitter closes the quote there). Read wrongly by both: a
  here-document's body is read as commands, so an `rm -rf` line in it may be refused though it only goes to a file;
  and a `cd` in a `case` branch (`case q in q) cd c ;; esac; rm -rf d`) is not seen, as on main;
- the `rd` and Remove-Item advice drops a trailing separator (`rm -rf a/`: a quoted `"…\a\"` would read as `\"` in bash;
  review w8124); a drive's root as the target (`rm -rf V:/`) gets no `rd` command (its quoted `"V:\"` would read as an escaped quote in
  bash): the refusal says to delete only the folders on it you made;
- it walks each one for a link by folder entry, never following one, within one budget for the whole command (20,000
  entries or 200 ms), reading each folder entry by entry so a huge flat folder stops at the budget too;
- a link found: **refused**, naming `` cmd //c rd //s //q "<winpath>" `` and Remove-Item (config `junctionRmFence` "on",
  unset). The path is quoted outside cmd's own string: w8074's review measured that `cmd //c "rd /s /q <path>"` reads a
  path with a space as two folders and deleted the wrong one. A tree holding a real symlink (`lstatLink=true`), which
  Git Bash's `rm` would only unlink, is refused too: rare (0 in the warn week), and `rd` deletes it just as well;
- a walk that runs out of budget: the command runs, with a note to use `rd` if the folder may hold a junction (a measured
  full walk of a 7,901-entry node_modules took 124 to 553 ms on LothDesktop, too slow to finish in the hook);
- one line per command to daemon.log and the portal log (the `junctionRm` signal):
  `junction rm (w8067, refused|warn): <session> hit target="…" link="…" lstatLink=<bool> unfinished target="…"`.

The w6266 warn week (2026-11-27 to 12-04, LothDesktop and BEAST) logged 0 real hits, 0 likely false positives and 1
unfinished walk (a node_modules).

**The recovery switch, which needs nobody at the machine:** config `junctionRmFence`, an owner's key (`set_app_config` or
the portal's settings).
- `"on"` (unset) refuses.
- `"warn"` only warns and lets the command run, as in w6266.

The portal sends the mode in each worker's launch spec, so a change reaches a worker at its next turn. A daemon older than
w8067 ignores the field and only warns. A scan that throws lets the command run, and the refusal names the `rd` command to
run instead.

## Per-slot fence (w5616, stage 3 of w5544, macOS and Linux)

Today the fence keeps a sandbox worker inside the worker root, but inside it the worker may write every folder workers
write (`openChildren` in `machine/lowIntegrity.ts`): one sandbox can write another's checkout, temp and cache clones,
and the shared folders. The per-slot fence narrows that to the slot's own folders. It goes out in two changes, warn
first (lothsahn's lockout rule: log the denials and block nothing, test a recovery route that needs nobody at the
machine, then enforce in a later change once the warn logs are clean).

**Setting.** daemon.json `slotFence`, sent with `ops_worker machine_update slot_fence off|warn|on` (installer:
`--slot-fence`, `-SlotFence`). Every OS writes it; macOS and Linux act on it, and Windows ignores it: the per-slot fence is macOS and Linux only
(lothsahn: "Stop after stage 3 on Windows").

- `off`: unset, and the recovery. Nothing runs.
- `warn` (this change): nothing is refused, and the daemon watches. See below.
- `on`: the enforcing fence (below, "The enforcing fence"). Each sandbox agent writes only its own slot's folders in
  the closed root folders, and the watch keeps logging.

**The way back** is `machine_update slot_fence off`. The update restarts the daemon, and the next start runs no watch
and no fence. It needs nobody at the machine. Before `on` ships, that route is tried on a machine that has `on`.

**One slot's write set** (`slotWriteSet` in `machine/slotFence.ts`):

- its sandbox: `sandboxes/<slot>`, or for a light agent folder (`agentN`, w5924) `sandboxes/agent-work/agentN`. A
  name that is no sandbox id (`SLOT_WRITE_ID`, the portal's own rule: lower case, digits and `-`; so `..`, `a/b`, an
  empty name or `SLOT1`) and the name `agent-work` itself are no slot and get an empty set, not one entry of it (review
  w7708 of #1844). Upper case is refused, not folded, since on a Mac's case-insensitive disk it would name another
  slot's folder
- its editor's temp, `tmp/editor-<slot>`
- its cache clones, `cache/slots/<slot>` (w5615)
- its game data, `gamedata/sandboxes/<slot>`
- each of its sessions' temp folders, `tmp/ffa-<id>`
- its transcripts, under the transcript lock's rules
- the devices and the named exceptions outside the root, as today
- `nightly-history`, only while one of its sessions works a nightly-run request (`nightly`: the portal marks that
  session exempt "nightly", the mark `runs/start` checks). The night keeps its history and the lab lock there. A
  fetched lab fixture is added to `nightly-history/fixtures` by the daemon (`installFixture`), so no other slot writes
  the folder (w5616)
- its claims folder of the ffu build gate, `ffu-sandboxes/build-gate/claims/<slot>` (`buildGateClaimsDir`, w5616).
  Since ffu #1572 the gate (`tools/ci-runners/build_gate.py` in Final-Factory/ffu) keeps a worker's claims there, by
  `FF_SANDBOX_ID`, and opens `admit.lock` and `slot-N.lock` read-only when it may not write them: an flock needs no
  write (measured on m5 under Seatbelt: a read-only fd took and contended the lock; Landlock has no right for locks).
  The rest of `build-gate` is no slot's. Under enforce the lock files and each slot's claims folder must exist before a
  fenced worker starts (Landlock rules hold existing paths; a missing lock file runs that step ungated):
  `ensureBuildGateFiles` (machine/buildGate.ts) makes them as the daemon, never through a link, for the enforce stage
  to call. A branch of ffu from before #1572 still writes `build-gate/claim-*` and opens the locks to write, so under
  enforce its gate runs the step ungated and says so until the branch merges main

On Linux, TMPDIR stays in the session's own temp folder and `/dev` stays writable.

**What `warn` logs** (`watchSlotFence`). The daemon watches only the folders the enforcing per-slot fence (`on`) actually
closes to sandbox workers (`slotFenceWatched`, w9186):

- It takes `SLOT_CLOSED_CHILDREN` (`claude`, `gamedata`, `nightly-history`, `test-history`, `tmp`) less `sandboxes` and any
  folder already locked (the daemon's, secrets, transcripts, `repo` under the store lock, or the shared lock's folders).
- On macOS it also watches `slotShut` (`unity-slots/{procs,shell-groups,zsh}` and `ffu-sandboxes/build-gate`), which Seatbelt
  denies and gives back per slot. On Linux Landlock leaves those open whole, so they are not watched.
- Folders that stay open to every worker under `on` (`cache/sccache` and the other non-slot children of `cache`, `home`
  outside `workers`/`editors`, `player-cache`, `gamedata-home`, and on Linux `unity-slots` and `ffu-sandboxes`) are not
  watched, so a `slot fence (warn): ... is refused` line never names a folder where writes actually succeed.
- Inside a watched folder it skips a first-level entry that belongs to one slot or session (`slotOwnedTop`): `tmp/ffa-*`,
  `tmp/editor-*`, `gamedata/sandboxes`, `claude/projects`, `claude/ff-slots`, `test-history/<slot>`, and on macOS
  `unity-slots/{procs,shell-groups}/<slot>` and `ffu-sandboxes/build-gate/claims`.
- A changed folder below a watched one gives one line an hour: `slot fence (warn): <file> changed; ...`. At a watched
  folder's top each changed name gives one line an hour, at most 20 names an hour per folder; past that, one line says
  the rest are not logged until the hour is over (w6851's review).
- Writes the daemon marks as its own (`sharedWrites`) are left out.

Linux names no writer for a file event to an unprivileged reader: inotify gives no pid, and fanotify needs
CAP_SYS_ADMIN. So a line means only that a file changed. A worker, an editor (Linux editors start unfenced:
`editorFence`) or the daemon may have written it. Writes into a peer slot's own folders are not watched. The enforcing
fence refuses those, and that is measured: w5600 on m5, w5601 on biscuit. macOS has the same limit in this change.
Whether a `(with report)` allow rule can name the writer on macOS is being tested on m5 (w6844, "w5616 m5 leg").

Measured on biscuit (Ubuntu, Linux 7.0.0-38, Landlock ABI 8), 2026-11-28: the warn watch ran read-only on the live
root for 10 minutes, across 19 folders. It logged one line: `tmp/bench.queue/timed.*.json` (the bench queue). Before
`on`, the bench queue, the unity-slot arbiter's folder, `claude/` (Claude Code's home: `.claude.json`, sessions,
shell snapshots, plugins) and `gamedata-home` each need a route that is not a shared write.

Biscuit's first warn day, 2026-11-29 00:08 to 12:09 UTC (`slot_fence warn` sent by lothsahn's orchestrator; the
daemon started 13 more times after that and every start logged warn): 342 lines, 4 of them the 20-names cap.

| Folder | Lines | What writes it | Route needed before `on` |
|---|---|---|---|
| `claude/` top: `.claude.json`, `policy-limits.json*`, `remote-settings.json*`, `.last-cleanup` | 87, plus 128 of their atomic temps | every Claude Code session | a Claude home per slot, or these files allowed |
| `claude/` `sessions`, `shell-snapshots`, `backups`, `session-env`, `plugins` | 63 | every Claude Code session | as above |
| `repo/config` | 14 | git in a worktree sandbox (biscuit's are worktrees of the clone: `git rev-parse --git-common-dir` is `<root>/repo`) | slot repos and `store_lock on` first; until then `repo` stays in the set |
| `player-cache/` | 20 | player builds and their pins | the player slot pool's own route |
| `test-history/`, `nightly-history/` | 19 | test and nightly runs | `test-history/`: done, each slot's own subfolder `test-history/<sandbox>` (below); `nightly-history/`: the slot of a session the portal marks exempt "nightly" (it works a nightly-run request) gets it (`slotWriteSet` `nightly`), and the daemon adds a fetched lab fixture to `nightly-history/fixtures` itself (`installFixture`, w5616); another slot's ad hoc run keeps its own history (`FF_NIGHTLY_HISTORY`), as the game's scripts/nightly/README-sp.md asks already |
| `tmp/bench.queue`, `unity-slots/jobs`, `tmp/lic-check.log` | 7 | the bench queue, `unity-slot run`, the licence check | the daemon's rpc (`bench/*`, `runs/*`); `unity-slots/jobs`: done, a detached run's job files are in its session's own temp folder (below) |

The watch sees two levels, so a worktree's writes deeper in `repo` (objects, refs, `worktrees/<slot>`) are not
counted. Atomic temps (`<name>.tmp.<random>`) used up `claude/`'s 20 names an hour four times that day. Since
`ATOMIC_TMP` (`machine/slotCaches.ts`) they key and log as the file they become.

m5's warn day, 2026-11-29 00:07:58 to 18:00:22 UTC (macOS; read by w5616's second worker): 640 lines.

| Folder | Lines | What writes it | Route |
|---|---|---|---|
| `tmp/zshXXXXXX` | 258, plus 8 of the 20-names cap | zsh here-documents of every worker (`TMPPREFIX=<root>/tmp/zsh` from the macOS fence's env) | done: each agent's own temp folder (below) |
| `claude/` top and `sessions`, `shell-snapshots`, `plugins`, `backups`, `session-env` | 212 | every Claude Code session | a Claude home per slot (`slotClaudeHome`, below) |
| `tmp/claude-code` | 20 | Claude Code's temp and messaging socket (`CLAUDE_CODE_TMPDIR` from the macOS fence's env) | done: each agent's own temp folder (below) |
| `unity-slots/shell-groups` | 20 | each worker's shell (`machine/shellGroups.ts`) | done: each slot's own subfolder `shell-groups/<sandbox>` (below) |
| `repo/config`, `FETCH_HEAD`, `objects` | 24 | git in a worktree sandbox | slot repos and `store_lock on` |
| `test-history/` | 14 | the game repo's test recorder | done: each slot's own subfolder `test-history/<sandbox>` (below) |
| `ffu-sandboxes`, `cache/cargo`, `tmp/bench-status`, `home/.unity-mcp` | 9 | ffu-slot, cargo, the bench queue client, the editor's HOME | `tmp/bench-status`: done, a worker's ticket keeps it in its own temp folder (`benchStatusDir`); `cache/cargo`: done, each slot's own clone ("Cargo home" below); `home/.unity-mcp`: done, each fenced editor's own home (`editorHomeDir`, below); `ffu-sandboxes/build-gate`: done, each slot's own `claims/<slot>` and read-only locks (ffu #1572, `buildGateClaimsDir`, above); the rest each its own route |

m5 under the ffu-slot lease, 2026-12-06 18:00 to 12-07 08:40 UTC (macOS; `slot_fence warn`, slot repos, slot Claude homes
and the lease all on; read by a later w5616 worker): 75 lines.

| Folder | Lines | What writes it | Route |
|---|---|---|---|
| `ffu-sandboxes` top (`slots.json` 11, `take-sweep.log` 6) and `.lock-line` 10 | 27 | 24 of them the daemon's own takes and releases (`ffu/slot`), reported late; 2 a worker's own take; 1 not traced: see below | the late ones: done, an event is dated by its entry (`DaemonWrites.owns`, `changed`); a worker's own take: the lease's stage 3 |
| `cache/sccache` | 15 | CI runners, and the slots' sccache servers (`ffu-slot take` starts one in its holder's fence) | open: `slotWriteSet` has no route for it, and without one the take falls back to read-only (`compileCache.ts`), which undoes w8290's read-write choice: a person's decision |
| `ffu-sandboxes/repo` (`config` 10, `FETCH_HEAD` 2, `gc.pid` 1) | 13 | the worker's own git in its ffu slot, a worktree of that shared clone (`git push -u` writes the branch's upstream) | the lease's stage 2, each slot its own clone (docs/ffu-sandboxes.md) |
| `unity-slots/shell-groups` top `.tsv` | 11 | the daemon's 7-day prune of files from before the per-slot subfolders | none needed: all 11 named files were gone on 12-07 and the newest top-level file is of 12-01 |
| `claude/plugins` | 8 | an agent started in the shared home (its slot home not ready, `server/claudeHome.ts`), and the agent tools publish | the enforce stage must start no agent in the shared home |
| `tmp/bench-status` | 1 | not traced to a process; the daemon's own tickets write there (`machine/benchQueue.ts`) | to check before enforce |

**Late events** (w5616). Of those 27 `ffu-sandboxes` lines, 22 came 2.0 to 9.0 s after the daemon.log line of a daemon-run
take or release (`ffu slots: ... exit 0`), and 8 of the 10 `.lock-line` lines named a lock ticket (`<time>-<pid>-<random>`)
whose own time lay inside such a run: made and removed by the daemon's run, reported late. Two more tickets were of runs
16 min and 2 h 12 min before their line. The daemon marked those runs (`sharedWrite`, `FFU_SLOT_RPC_OWNED`), but the watch
judged an event by when it arrived, and `DAEMON_GRACE_MS` (2 s) had passed: the 28 and 33 ms measured for w6274 do not hold
on a loaded Mac (on 12-07 the repo's own watch tests, which allow a real file's event 2 s, failed on m5 with and without
this change). Now the watch passes the entry's last change (mtime or ctime, the later; null when it is gone) to
`DaemonWrites.owns`, which remembers each finished write for an hour (`DAEMON_WINDOW_KEEP_MS`): an entry that changed inside
a daemon write there is the daemon's however late its event comes, and a gone entry's event is for `DAEMON_GONE_GRACE_MS`
(30 s) after the write ended. A worker's write after the run has a later time and is logged as before, so a line that still
comes after a daemon run now names a real writer. A ticket's event more than 30 s late still makes a line.
Not the daemon's: one ticket and `slots.json` at 12-06 18:09:23 with `repo/FETCH_HEAD`, no daemon run within 6 min (a take a
worker ran itself, the fallback of a host older than the lease), and one `take-sweep.log` line 20 s after a run (its file
changed after that run; not traced).
The daemon's automatic `ffu-slot sweep` (`ffuAutoSweep`, machine/daemon.ts) took the same lock unmarked; it is marked now
with the same list (`ffuSlotOwnedPaths`).

**Unity slots mailbox** (w5616). Two folders in `<root>/unity-slots` were written by every slot, and each now has a route that
is a folder of the writer's own. `unity-slot run --detach` writes `job-<id>.json` and `job-<id>.exit.json` to
`<TMPDIR>/unity-slot-jobs` when its `TMPDIR` is the agent's own `ffa-<session>` temp folder (`sessionTempOf`,
`machine/benchQueue.ts`), else to `<root>/unity-slots/jobs` as before. It is the session's temp and not a sandbox folder
because a session can move to another sandbox and keeps its `TMPDIR`. `unity-slot wait` looks in the session's folder first,
then in `unity-slots/jobs` (a job started before the update). On macOS a worker's zsh appends to
`unity-slots/shell-groups/<sandbox>/<session>.tsv` when the daemon has made that folder (`shellGroupsSlotDir`,
`machine/shellGroups.ts`; `FF_SANDBOX_ID` is checked as `procsMailbox` checks it), else to the top folder as before. The daemon
makes the folder when it starts a sandbox agent, and `readShellGroups` reads the top folder and every sandbox folder, so one
session's shells in several folders (it moved) are all found. `slotWriteSet` takes the mailbox as `slotsDir` and then holds
`procs/<sandbox>` and `shell-groups/<sandbox>` (nothing calls it with that yet: the enforcing fence is a later change). This
needs a daemon update; a worker of an older daemon keeps writing the top folders.

A link planted in the top folder (review P3 on #1807, by agent9 on m5: `[[ -d ]]` and `mkdir -p` pass for a symlink to a
folder, and a worker can write the top folder, so it could plant `shell-groups/<another sandbox>` as a symlink into that
sandbox's folder) no longer survives: the daemon makes each slot folder with `ensureOwnDir` (`machine/ownDir.ts`), which
removes whatever sits there that is not a real folder (a symlink or junction: the link itself, through `server/fsLink.ts`
`isLink`/`removeLink`, never what it leads to; a file: deleted) and then makes a real one. A real folder and its files stay.
It runs each time the daemon starts a sandbox agent, so a link planted later is replaced at the agent's next start; a plant
between that start and a write is not closed by this (the enforcing fence is).

**Test history spool** (w5616, every OS). The game repo's editor recorder wrote every slot's runs into the one
`<root>/test-history/`. It now writes a sandbox's runs to `FF_TEST_HISTORY_DIR`, which the daemon gives each sandbox agent and
each sandbox's Unity editor as `<root>/test-history/<sandbox>` (`testHistorySlotDir`, `machine/testHistorySpool.ts`: the same
sandbox-name rule as `procsMailbox`; none for a name that is no valid sandbox id, and none without a worker root). The
daemon makes the folder with `ensureOwnDir` when it starts the agent and at each editor start (`editorLaunchEnv`), and when it
cannot make it, the process starts without the variable and the recorder keeps to the shared folder. A fenced Windows editor
keeps the variable (`machine/editorEnv.ts` SWITCHES). The spool reads the top folder, then every subfolder with a valid
sandbox name (the folder's name is the run's sandbox; a link is skipped), then each sandbox's `Library/FFTestHistory`, and a
portal answer finds the file in any of them. `slotWriteSet` always holds `test-history/<sandbox>`, and the warn watch skips
each valid-named subfolder as slot-owned (`slotOwnedTop`) but still logs a record written at the top. This needs a daemon
update and the game repo's recorder change (a separate game PR); until both land the shared folder keeps working.
`ensureOwnDir` (`machine/ownDir.ts`) makes the folder: it removes a link or file planted there, and it checks the folder
again after it makes it, because a link planted between the two steps would pass a recursive mkdir. Still not a real
folder throws. The history callers then drop the variable; the shell-groups caller keeps the top folder, and the
`.zshenv` takes a sandbox's subfolder only when it is a folder and not a link (`! -L`). The re-check narrows the race but
cannot close it: a worker that can write the top folder could still swap the folder for a link after the check, before
the first write. That closes only when the per-slot fence shuts the top folder (review of #1815, P3-1 and P3-3).

**Agent home** (w5616). With worker isolation on (w7343), a sandbox agent's HOME is `<root>/home/workers/<sandbox>`
(`workerHomeDir`, `server/workerIsolation.ts`). `slotWriteSet` always holds it, and the warn watch skips `home/workers` as
slot-owned (`slotOwnedTop`). The editors' entries beside it in `home` (`.config`, `.local`, `.unity-mcp`) stay watched.
The skip is per top-level name, so a file, or a name that is no sandbox id, written at the top of `home/workers` is not
logged either (unlike `test-history`); only the agent host writes there, outside every fence (review of #1815, P3-2).
On Windows each home also holds `AppData\Local`, `AppData\Roaming` and `AppData\LocalLow` (w7805,
`ensureWindowsProfileDirs`): without `AppData\Local`, .NET Framework's `GetFolderPath(LocalApplicationData)` answers "" and
MSBuild 18's FileTracker fails a C++ build with MSB4018 GetOutOfDateItems. They are made with the home at each launch, and
the daemon's start (an update restarts it) heals every existing home in `home/workers` (`healWorkerHomes`), one log line
per home it changed.

**Cargo home** (w5616). With `sharedLock` warn or on, a sandbox worker's CARGO_HOME is its slot's own clone,
`cache/slots/<sandbox>/cargo`, made from `cache/cargo` like the other slot caches (`machine/slotCaches.ts` `SLOT_CACHE_TOOLS`),
and `cache/cargo` becomes a seed: watched under warn, read-only under on (`machine/sharedLockPaths.ts` `SHARED_SEED_DIRS`).
`ffu-slot take` keeps it, because `workerCargoHome` keeps a CARGO_HOME inside the root. Unlike uv, pip or npm, nothing is
merged back into the seed: cargo trusts what sits in its home (`registry/src` is unpacked source it builds as is), so one
slot's entry must never reach another. So the seed never grows, and the daily refresh of an idle sandbox's clones
(`REFRESH_MS`) replaces its cargo clone with the seed again: a crate the seed lacks is downloaded once per slot per refresh,
about daily. The path stays the same, so only the downloads repeat, not the build. The cost is one copy of the seed per
sandbox: 619 MB on biscuit (measured 2026-12-01, `du -sh cache/cargo`). Where the daemon's CARGO_HOME sits elsewhere in the
root (LothDesktop's `tools/cargo`), `cache/cargo` may be empty, and each slot then downloads its crates.

Two costs of this, from review w7445:
- **An ffu slot's warm target and another sandbox's CARGO_HOME.** Cargo's fingerprint holds each registry crate's source
  path, so a target built with one sandbox's CARGO_HOME rebuilds every dependency when a worker from another sandbox builds
  in it (w7445 measured it on m5 with cargo 1.94.0: `Dirty itoa v1.0.11: the path to the source changed`). A cold ffu build
  took 221 to 366 s (docs/ffu-sandboxes.md). So `ffu-slot take` records the CARGO_HOME each slot was last built with
  (`slots.json` `cargoHome`: the one `take` exports, or for a Medium agent, which `take` exports none to, the one its
  environment names, `<root>/cache/cargo` for a non-sandbox one; `(inherited)` only when that is not known). Among the slots
  the usual order picks from (the branch's first, clean before one that needs a rescue: a holder's work, or anything
  uncommitted in a released slot, review w7455), those built with the taker's home go first. Only when none was is a clean
  slot built with it taken instead, so the preference never makes a rescue the usual order would not (review w7454: under
  pin enforce a refused rescue fails the whole take). A take of a slot built with another home, or an unknown one, prints
  that its dependencies rebuild once. The order runs git status at most once per slot and take, and only on the slots a tier
  looks at: the branch's when it has one, else every free slot (review w7456).
- **It isolates less for ffu builds than it seems.** A slot's `ffu-sandboxes/<slot>/target` is still shared by whoever takes
  the slot next, build-script output and rlibs included; that is `ffu-sandboxes`' own route (the table above).
  That route is the lease (w5616, daemon.json `ffuSlotLease`, docs/ffu-sandboxes.md "The lease"): the daemon takes and
  releases slots, each slot builds with its own CARGO_HOME (`ffu-sandboxes/slot<N>/cargo`), and a worker will write only the
  slot it holds.

"on" is not held off by a missing cargo (or dotnet) clone (`sharedLockBlockers`; the tools marked `lateClone` in
`SLOT_CACHE_TOOLS`, and only a tool with no merge rule may be one, pinned in slotCaches.test.ts): under "on" a sandbox's env names its own
folder whether or not the clone is made, and a tool with no merge rule loses only a download. Without this, every sandbox
made before cargo joined `SLOT_CACHE_TOOLS` would hold "on" to warn for the whole daemon run after the deploy, since the
daemon decides "on" once at its start and clones one sandbox per 10-minute tick.

biscuit's warn lines from 2026-12-01 08:00 to 13:00 UTC, after the slot Claude homes, read by w5616 from the daemon's log:
`test-history/` top 20 (each slot's own folder since #1813), `repo/config` 6 (the store lock's route), `claude/plugins/
known_marketplaces.json` 5, `tmp/bench.queue/timed.*.json` 3 and `tmp/bench-status` 1 (older game branches' bench
client), `ffu-sandboxes` 6 (`slots.json`, `slot<N>/holder`, `repo/FETCH_HEAD`, `build-gate/claim-*`: ffu-slot), `home/
workers/<sandbox>` 2 (above), `claude/.claude.json` and its backup 1 each, `cache/cargo/.global-cache-journal` 1.

**Editor home** (w5616, every OS). A fenced sandbox editor's home was the one `<root>/home` (HOME on Linux and macOS, plus
CFFIXED_USER_HOME; APPDATA, LOCALAPPDATA and USERPROFILE on Windows), so every slot's editor wrote the same Unity prefs, logs and
`.unity-mcp` status folder. Each now gets `<root>/home/editors/<sandbox>` (`editorHomeDir`, `machine/editorHome.ts`: the id check
of `workerHomeDir`; none for an invalid id), with `UNITY_MCP_STATUS_DIR` at its `.unity-mcp` and, on Windows,
`<home>\AppData\Roaming` and `\Local`. The daemon makes it with `ensureOwnDir`, on `home/editors` first and then on the home, at each editor start
(`Daemon.ownEditorHome`), so a link planted at either is replaced, not followed (review of #1816, P2);
when it cannot, or the id has none, that start keeps the shared `<root>/home` and the log says so. The macOS Seatbelt profile and
the Linux Landlock rules are built per home, so each names its own (and still the workers' other grants: `<root>/home` stays a
worker child, so the Windows Low label and the Landlock `--rw` already cover the new folder). On Linux a home with no prefs
is seeded from the shared `<root>/home`'s plain `prefs` files first (never a link), then from the person's home
(`seedLinuxEditorHome`); macOS and Windows homes start empty. The daemon reads the shared status folder and each editor home's
(`addMcpStatusDir`, at each editor start, and every one already there from the daemon's own start on macOS and Linux, with
the shared one, whatever the fence switches say: review of #1816, P1), so an editor that ran through a daemon restart, or
was started before the update, is still found. `slotWriteSet` always holds the slot's editor home, and the warn watch skips `home/editors` as slot-owned (the per-name skip
of `home/workers` above: a file at the top of `home/editors` is not logged either).
The review of #1816 found two P3s here, and w7451 (ff-factory #1820) fixed both. A status file in a slot's own `.unity-mcp`
now counts only for that slot's project (`statusTrusted` in `server/unityHang.ts`). Each status read takes only a plain file of
at most 1 MB, and since w5616's answer to review w7453 the cap counts the bytes actually read (`readCappedSync`), so a file
that grows after the size check is refused too. Every status folder gets these checks, the shared ones included.
**Left for the enforce stage** (review w7453 of #1820, P3): the shared status folders are still open to every worker, and
`statusTrusted` cannot judge a file in them, because the newest file wins there. Slot A's worker can plant a file naming slot
B's project and redirect B's bridge port. On Linux the shared folder is `<root>/home/.unity-mcp`, outside `slotWriteSet`.
On macOS it is `~/.unity-mcp`, a named exception every worker gets (`server/workerFence.ts`, the `home('.unity-mcp')` grant),
which the enforcing macOS profile must drop for sandbox workers, whose fenced editors write their own editor home's
`.unity-mcp` (#1816). On both, the shared folder is also where a worker's own `unity-slot run` editor writes its status:
`workerEditorStatusDir(root)` is `<root>/home/.unity-mcp` on Linux (machine/unityMcp.ts), the daemon hands it to every
sandbox worker as `FF_UNITY_MCP_EDITOR_STATUS_DIR` (machine/daemon.ts) and `unity-slot run` sets it as that editor's
`UNITY_MCP_STATUS_DIR`. So before `on` closes the folder, the enforcing change must first move worker-started editors'
status to a per-slot folder (the slot's editor home), or `on` would cut those editors' bridges. Windows keeps the shared
folder open: it gets no per-slot fence (lothsahn: "Stop after stage 3 on Windows").
`home/workers` (the agents' homes) and a worker's own `unity-slot run` editor (`FF_UNITY_EDITOR_HOME`, `workerEditorStatusDir`)
are not moved.

**Bench timing log** (w5616). `tmp/bench.queue` was the other shared folder a worker wrote: the timing audit log
`timing.jsonl` (`logTiming` in `server/timingGuard.ts`, and the game repo's `scripts/bench/timing_gate.py`). A line now goes to
the daemon's `bench/timing` call (`machine/benchProxy.ts`), which appends it to `<root>/daemon/bench.queue/timing.jsonl`
(`benchQueueDir(benchLockDir(root))`), a folder workers cannot write. The daemon sets the line's time, and its session and
sandbox come from the caller's token, never the body. It rotates the log to `timing.1.jsonl` above 2 MiB. The direct append
to `<root>/tmp/bench.queue/timing.jsonl` stays only as the fallback for an older daemon (the call answers 404, or does not
answer) or a host with no daemon rpc. The bench state reads both files (`readUntimedAll`, `machine/benchState.ts`).

**Session temp for zsh and Claude Code** (w5616, every OS). `sessionTempEnv` (`server/cleanup.ts`) gives each agent
`TMPPREFIX=<its temp>/zsh` and `CLAUDE_CODE_TMPDIR=<its temp>` beside TMP, TEMP and TMPDIR, and the daemon spreads
the fence's env before it (`machine/daemon.ts`, the agent launch env), so the two shared folders are only the fallback
of a launch with no temp folder of its own. Claude Code (2.1.299, measured in its bundle) keeps its socket at
`<CLAUDE_CODE_TMPDIR>/cc-socks/<pid>.sock` when that path is at most 103 bytes, else in `/tmp`; with a 36-character
session id under `/Users/<name>/ffw/tmp` it is about 90 (`server/w5616SessionTemp.test.ts`). On Linux
`XDG_RUNTIME_DIR`, when set, still holds the socket.

**Signals and abstract sockets on Linux.** Every Landlock run is scoped for signals at ABI 6+ (`SCOPE_SIGNAL`), and
each worker is its own domain. So a worker's signal to the daemon or to a peer slot's processes is already refused:
`kill -0` of the daemon from a worker gave "Operation not permitted" (biscuit, 2026-11-28). `ff-landlock.py
--scope-abstract-unix` adds `LANDLOCK_SCOPE_ABSTRACT_UNIX_SOCKET`. Every fenced Claude agent runs with it (w8066,
`writeLock.ts` `AGENT_SCOPE_ARGS`), so its slot's sccache server, on an abstract socket, is its own; its `DISPLAY` is
rewritten to the path form (`pathDisplay`). Measured on biscuit:

- Without it, an abstract socket made outside the domain is reachable, and so is `@/tmp/.X11-unix/X0` (the X server).
- With it, both are refused (errno 1).
- A socket made inside the same domain still connects (`machine/slotFence.test.ts`).
- A run under the option reaches X only through its path socket, so its DISPLAY must be in path form,
  `unix:/tmp/.X11-unix/X0`. libxcb does not fall back from the abstract name.

### The enforcing fence (`on`, w5616)

`on` gives each sandbox agent its own write set inside the root, on top of the worker fence. It is built per launch,
because the worker fence (`workerFence`) and the write lock (`writeLock`) are worked out once per daemon run.
`slotScopeFor` in `machine/daemon.ts` reads `slotScope` in `machine/slotFence.ts` and makes the slot's own folders first
(`slotDirsToMake`, `ensureOwnDir`: a link planted there is replaced, not followed). It makes none behind a link or a file
on the way to it (`slotLinkOnTheWay`; review w9113 B2: a recursive mkdir follows a link in a parent), and logs it once.
It also makes the ffu build gate's lock files and the slot's claims folder once per sandbox (`ensureBuildGateFiles`;
review w9115 N-a: the fence closes `build-gate` and leaves the locks read-only, so the daemon, not a worker, makes them).

`on` enforces only when `slot_claude_home` and `path_fence` are both `on` too (review w9115 R1, N-b). Without per-slot
homes every slot starts in the one shared Claude home, whose settings, hooks and plugins run in every peer; without the
path fence the slot shims sit in the shared `unity-slots/bin`. Either way one slot could still run code in its peers, so
the daemon logs once ("slot fence: on, but not enforcing: ...") and launches each agent as under `warn`. Its rules are
then:

- **Closed** (`SLOT_CLOSED_CHILDREN`): `claude`, `gamedata`, `nightly-history`, `sandboxes`, `test-history` and `tmp`.
  These are no longer open whole. The slot writes only its own entries in them.
- **Open child by child** (`SLOT_PARTLY_CHILDREN`): `cache` and `home`. Everything in them stays open except the
  folders where each slot has its own: `cache/slots`, `home/workers` and `home/editors`.
- **Its own:**
  - every `slotWriteSet` entry;
  - its Claude home `claude/ff-slots/<slot>`;
  - the shared `claude/projects`, where its transcripts go. Under the transcript lock it gets only its own
    conversation (`ownTranscriptRules`, `writeLockSpawner`).
- **Closed whole, its own subfolder kept** (`slotShut`; review w9113 B1): the Unity slots mailbox's `procs`,
  `shell-groups` and `zsh` (on macOS every sandbox agent's zsh sources `zsh/.zshenv`, so a slot that wrote it, or a
  peer's `procs` or `shell-groups` entry, ran code in a peer's fence), and `ffu-sandboxes/build-gate`. The slot's own
  `procs/<slot>`, `shell-groups/<slot>` and `build-gate/claims/<slot>` are in its write set.
- **Anchored** (`slotAnchor`; review w9113 B2, N7): each grant is given at a real path: the deepest configured folder
  holding it (the sandboxes, temp, game data or Unity slots folder, else its root child) as it resolves, then the rest as
  written. A link a slot plants at its own folder, or at a shared parent on the way to it, leads the grant nowhere. A grant
  with no anchor (its base is missing) is not given, logged once (`slotDropped`).
- **macOS** (`slotRules`, `TASK_RULES` in `server/workerFence.ts`):
  - the closed children leave the open list;
  - a deny of the per-slot folders in `cache` and `home` and the closed-whole ones, then an allow of the slot's own at
    their anchored paths (later rules win);
  - `mach-priv-task-port` and `mach-task-name` only toward processes inside the same fence.

  Signals were fenced already (`SIGNAL_RULES`). `ps` is setuid and was refused under the fence before this change. The
  procs broker reads processes for workers.
- **Linux** (`writeLockArgs` `slot` in `machine/writeLock.ts`):
  - the closed children join the except list;
  - `cache` and `home` become `--rw-children ... --except`, merged with the shared lock's excepts;
  - the own folders are `--rw-at PATH REAL` grants: `ff-landlock.py` opens PATH without following a link at it, and
    grants it only when it is at REAL (`/proc/self/fd`), else says so on stderr and leaves it out;
  - `unity-slots` stays a whole `--rw` grant: `procs`, `shell-groups` and `zsh` are used only on macOS;
  - a grant the lock drops (under `cache` or `home`, which it does not narrow further) is logged once (review w9113 N3).

  Signals and abstract sockets were fenced already (`--scope-signal`, `--scope-abstract-unix`).
- **A launch outside its slot's Claude home.** If CLAUDE_CONFIG_DIR is not the slot's home (its home not filled yet,
  in the minutes after `slot_claude_home` is first turned on, w7646), the launch gets nothing more: `claude` stays closed
  to it but `claude/projects`, and the daemon logs one line saying so (`slotForHome`, `slotClaudeArgs`). Review w9115 R1:
  the earlier grant (`claude` but `ff-slots`, w9113 B3) left the shared home writable, and its settings and hooks run in
  every peer that starts there; a slot could also force that grant by putting a link at its own home. Such an agent cannot
  write its own config (a guess: it may fail to start); the way back is `slot_fence off`.
- **The mailbox folders are the daemon's own.** `installShellGroups` (`zsh`, `shell-groups`) and the procs broker
  (`procs`) make them with `ensureOwnDir`, and write each zsh file to a new name renamed in, so a link a slot planted
  there before `on` is replaced, not written through (review w9115 R2). At each daemon start `zsh` keeps only its five
  files, each written new and renamed in even when its text is equal (review w9118 R2′): a `.zshenv.zwc`, which zsh loads
  in place of `.zshenv` when it is newer, is removed, and so is a hard link at `.zshenv` to a file in a slot's own folder.
- **Shell-group records are verified against known hosts (w9136).** Because each slot writes its own
  `shell-groups/<sandbox>/<session>.tsv`, the daemon (`LeftoverReaper` and `procsBroker`, via `ShellGroupTracker` in
  `machine/shellGroups.ts`) never trusts a record's fields on their own:
  - A record is accepted only when its leader strictly descends (by parent pid) from that session's known live agent host
    (with consistent leader, host, and intermediate parent start times). The daemon records verified leaders the first
    time they are seen alive so later looks still claim the group after the host exits (orphanhood) or the leader exits
    leaving orphans; unverified leaders (a person's Terminal/apps, a peer's shell tree, or a dead leader never seen under
    the host) are ignored, and recorded end times are clamped to `start + MAX_LIFE_MS`.
  - A record in `shell-groups/<sandbox>/<session>.tsv` must come from a regular file (symlinks skipped), must name that
    exact `<sandbox>`, and the daemon reads only sessions it knows run (or already verified a leader) in that sandbox.
  - Under `slot_fence` `on`, the daemon stops reading the shared top folder `shell-groups/` (`skipTop: true`) and reads
    only the per-sandbox subfolders.
- **`on` with nothing under it.** With the write lock (Linux) or the worker fence (macOS) off, `on` enforces nothing;
  the daemon logs that once (review w9113 N5).
- **Temp root.** The sessions' temp folders are found under `agentTempRoot(tempDir)`, the system temp when `tempDir` is
  unset, as the daemon makes them (review w9113 N6).
- **A temp or sandboxes folder in another root child.** If daemon.json puts one there, that child stays open whole,
  and the daemon logs it once (`wide`).

**Still shared under `on`** (later routes):

- On Linux `unity-slots` stays open whole; on macOS only its shared `procs`, `shell-groups` and `zsh` are closed.
- `tools`, the shared tool installs, stays as the worker fence and the write lock leave it, the same for every slot
  (review w9113 N1); so does `repo`, below.
- `ffu-sandboxes` stays open whole on Linux, and on macOS every `ffu-sandboxes/slotN` (and `repo`, `slots.json`, etc.)
  stays open too — only `ffu-sandboxes/build-gate` is closed on macOS (w9139 measured `ffu-sandboxes/slot2` writable from
  a fenced worker on biscuit; review w9115 N-c had named only `build-gate`). **Decision (w9186):** a worker **should**
  eventually be limited to the ffu slot(s) it holds (because today any fenced worker, even an FF1 worker holding no ffu
  slot, can write into a peer's active `ffu-sandboxes/slotN/ffu` checkout or `target/`, including build scripts and
  `.cargo/config.toml`), **but it is not enforced yet** because closing `ffu-sandboxes` is not cheap or safe today:
  Seatbelt and Landlock write rules are fixed at process spawn, `ffuSlotLease` is still `"on"` (not `"start"`) on every
  machine, and workers take ffu slots mid-turn (every FFU worker under `"on"`, FF1 workers checking FFU, second-branch
  takes, and workers starting when all slots were busy). Closing `ffu-sandboxes` without pre-leasing (`ffuSlotLease:
  "start"`) plus a restage/re-spawn route for mid-turn takes would break those builds with `Permission denied`. Once
  `ffuSlotLease: "start"` rolls out and mid-turn takes have a restage route, `ffu-sandboxes` can join `SLOT_CLOSED_CHILDREN`
  warn-first with `slotWriteSet`'s existing `ffuSlots` grant.
- **Stale `pr_evidence.py` refresh outside the fence (w9186):** when `ff-pr` sees `STALE_EVIDENCE` between portal deploys,
  it asks the daemon's `evidence/refresh` RPC (`machine/evidenceGate.ts`) to refresh `<root>/tools-medium/final-factory-agents`
  outside the fence instead of running `claude plugin marketplace update` inside the fenced worker (which hit
  `Permission denied` on the closed shared `<root>/claude/plugins/marketplaces/final-factory-agents..clone` in w9171 on
  biscuit). If the daemon does not yet support `evidence/refresh`, `ff-pr` skips in-fence updates against a closed shared
  Claude home rather than hitting a refusal.
- `repo` stays open unless the store lock holds it.
- These stay open: `players`, `player-cache`, `gamedata-home`, the `cache` children other than `slots`, and the `home`
  entries other than `workers` and `editors`.
- `~/.unity-mcp` and `<root>/home/.unity-mcp` stay open: the editors' status folder, residual P3.
- On Linux, a `home` child made after an agent starts is not writable to it, because `--rw-children` lists the
  children at start.
- Sandbox editors (w5540) are not yet in a per-slot set. They keep the editor fence.
- On Linux `ffu-sandboxes/build-gate` stays open with the rest of `ffu-sandboxes`, so a slot can write a peer's claims
  there (review w9115 N-c); only macOS closes it.

**Measured on m5 (macOS), w9138 (2026-12-14), by a fenced worker in m5/slot1 with `on`** (five facts for the enforce-leg checks):

1. **Slot Claude homes are `<root>/claude/ff-slots/<slot>`, not `claude/slots/<slot>`.** The w9138 brief named
   `claude/slots`; that folder does not exist on m5. Daemon log line: `slot Claude homes (on): each slot's own Claude Code
   home in /Users/benryding/ffw/claude/ff-slots`. A leg brief names `claude/ff-slots/<slot>`.
2. **A fenced worker on macOS cannot read Seatbelt denials.** `/usr/bin/log show` answers `log: Cannot run while
   sandboxed` (plain `log` in zsh is a shell built-in, not the tool). A fence check's `log show --predicate 'sender ==
   "Sandbox"'` grep goes to the ops worker over ssh.
3. **Process listing is cut down inside the fence.** `/bin/ps` is refused (`operation not permitted: ps`), and `pgrep` and
   `lsof` show only the session's own processes. A signal probe finds peer pids from `daemon.log` and the socket table.
4. **One `slot fence (warn): .../claude/plugins/known_marketplaces.json changed` line per daemon update over the link is
   expected noise.** It is the tools update job refreshing the marketplace: the daemon's own write, not a worker's. Seen
   at 22:12Z, 23:10Z, 01:12Z, 18:11Z, 19:11Z, 20:01Z and 20:21Z.
5. **`claude -p` from a fenced worker's shell on macOS answered `Not logged in · Please run /login`.** The login is in the
   Keychain, and the read fence refuses `security` (exit 152). **The cause is not measured yet:** it may be the read fence
   (the Keychain is unreachable from the child) or the token not being passed to child shells. No probe has told them
   apart; do not state either as the cause.

**Rollout.**

1. `warn` comes first, on each machine.
2. `slot_claude_home on` and `path_fence on` come before `on` (without them `on` logs and enforces nothing).
3. `on` comes on a machine only with lothsahn's go.
4. Before `on` reaches a machine, the way back is tried on one that has it, with nobody there:
   `machine_update slot_fence off`, then the restart that update makes.
5. A machine that already has `on` in daemon.json starts enforcing at the first daemon restart after this change.

**Done when, per OS:**

- a slot's write into a peer slot is refused;
- its signal to a peer or to the daemon is refused;
- a normal worker day (git, uv, node, claude, a Unity batch compile) runs with no denial.

## Per-slot Claude Code home (w5616, every OS)

The warn day's biggest groups (table above) are Claude Code's own writes in `claude/`: `.claude.json`, `policy-limits.json`,
`sessions`, `shell-snapshots`, `backups`, `session-env`, `plugins`. Every session writes them, so the per-slot fence cannot
close `claude/` while every slot shares one home. lothsahn chose a home per slot (w5616, on r406: "Give each sandbox slot
its own Claude Code home; transcripts stay where the portal reads…"), rolled out warn first. It is one code path on every
OS (lothsahn, w5616: "Make sure every worker change applies to all architectures and except for a slow rollout for safety,
should eventually be on for all workers"): the rollout ends with `on` for every worker on macOS, Linux and Windows.

- **Where.** `<root>/claude/ff-slots/<slot>` (`slotClaudeDir`, `server/claudeHome.ts`), a slot id being a plain folder
  name. It sits inside `claude/`, so every fence today already lets a worker write it; the enforce change narrows that to
  the slot's own.
- **Transcripts stay where the portal reads them.** The home's `projects` is a relative link to `../../projects`, the
  shared home's (on a machine with the transcript lock, itself a link to `<root>/transcripts`); on Windows a junction,
  which needs no privilege and takes an absolute target. The portal, resume, the
  scrubber and `cliTranscriptPath` read the same folder as before. Landlock and Seatbelt match the resolved path, so
  `transcriptRules` (`machine/writeLock.ts`) and `ownTranscriptOf` (`server/workerFence.ts`) resolve the link first; a slot
  home whose link leads elsewhere gets no transcript rules and a log line.
- **Windows.** A slot home inherits the `(OI)(CI)low` label of `claude` (`machine/lowIntegrity.ts`), as the shared home's
  files do, so its Low worker writes it. The shared `projects` keeps its own Medium label (the transcript lock,
  `server/transcriptLabels.ts`), which a junction does not undo. The agent host labels a slot agent's own conversation Low
  at the shared folder's own path (`ownFiles`), never through the junction, which the Low worker could swap. Proven by
  `server/transcriptLabels.test.ts` "Windows: a slot's own home" on the Windows CI.
- **Made by** `ensureSlotHome`: at the daemon's start for every sandbox and every light folder (`agentN`, w7392)
  (`startSlotHomes`, one `slot Claude homes (<mode>):` line naming each slot's state; w7646: in the background, after the
  daemon is on the portal and its tray runs, see "Filled in the background" below), and before each sandbox or light
  folder agent's launch (`server/launch.ts`), so a slot added later or a link a worker broke is repaired. It carries `settings.json` once (as `carrySettings`: never `enabledPlugins`,
  `extraKnownMarketplaces` or credential helpers) and relinks `projects`: a link that leads elsewhere (a junction left on
  a root that moved, or one a worker swapped) is removed without following it, an empty folder is removed, anything else
  is renamed to `projects.replaced-<time>`, never deleted.
- **A link is never followed.** The daemon, the agent host and the tools publish run outside every fence, so a slot home
  (or `ff-slots`) whose real path is not its own place (`slotHomeInPlace`: a link a worker made) is left as it is, logged,
  never written or filled, and that slot's agents start in the shared home.
- **Plugins.** The agent tools publish (`worker.ts tools`, `publishAgentTools` `slots`) fills each slot home after the shared
  and Medium folders: about 25 MB a slot (measured on biscuit: ff-agents 8.4 MB, the marketplace 13 MB, the directory cache
  2.8 MB). Each home gets its own copy, not a link to the shared `plugins`, because Claude Code writes there at run time
  (`known_marketplaces.json`, the directory cache), which a read-only link would refuse once enforced. A slot that fails is
  a WARNING, not a failed publish. Until w7408 it ran `registerAgents.sh` with the slot home as `CLAUDE_CONFIG_DIR`: minutes
  of `claude plugin install` outside every fence, into a folder the worker could swap for a link to the person's own
  `~/.claude` after the one in-place check (review w7400). Since w7408 it seeds the slot from the Medium folder it has just
  installed, the same way as below, and never runs an install in a slot home.
- **Seeded at once (w7392).** A light folder (`agentN`, `machine/lightFolders.ts`, w5924) is made when a request needs one, so its
  home is made at its first launch, after the last publish: BEAST's `agent1` home was made at 08:29Z with no plugins and
  its agent started in the shared home (w7385). So `ensureSlotHome` (warn or on) seeds a home that is not ready
  (`seedSlotPlugins`): it copies the plugins from the Medium agents' folder `claude-medium`, which only the publish writes
  (from a fresh clone, no worker can write it) and which the publish keeps on the shared home's versions. It copies the
  cache folders `installed_plugins.json` names and the marketplace checkout `known_marketplaces.json` names, moves their
  paths into the slot's `plugins`, and turns those plugins on in the slot's `settings.json` (`enabledPlugins` and the
  marketplace's `extraKnownMarketplaces` entry, as `claude plugin install` does; without them they load disabled, measured
  with `claude plugin list`). w7408: it is built in `tools-medium/slot-plugins/<slot>.stage` (w7646; was `<slot>-XXXXXX`) (no worker can write
  `tools-medium`, so nothing can be swapped under the copy; on an elevated Windows publish it is given to the daemon's user
  there, then labelled Low bottom-up by `labelTreeSync`) and renamed in by the child held in the home (review w7400). What
  stood at `plugins` is renamed out (a rename never follows a link at its last name; a link is taken away) and kept as the
  one backup `tools-medium/slot-plugins/<slot>.replaced` (labelled Medium top-down first on Windows, junctions in it taken
  away; one holding a name ending in a dot or a space is removed instead), so the slot home holds no build or backup folder.
  The backup is a record, not a way back: those plugins were replaced because they were not on master's, so put back, the
  slot would still not read ready (review w7436). The way back is to delete the slot's `plugins`: its agents start in the
  shared home, and the next publish (or the slot's next launch) seeds it again. A seed that fails after it renamed the old
  plugins out never says "not seeded" for a slot that was seeded, and always removes its stage folder. About 21 MB and 0.6 s on LothDesktop (measured). Nothing is seeded when the Medium folder is
  not on the shared home's versions, or names a path outside its `plugins`: the home then waits for the publish, and its
  agent starts in the shared home, as before. Every later publish refreshes a seeded home like any other (`slotHomesIn`).
- **Filled in the background (w7646).** On LothDesktop (2026-12-02, CPU at 100%) the slot step ran before the daemon
  connected, one slot at a time, each in a child given 120 s: about 2 minutes a slot, 26 minutes off the portal, six slots
  timed out, and each timed-out child left a `<slot>-XXXXXX` copy behind (79 there). The time is icacls processes: one
  slot's 194 folders took 960 of them (a read, a `<dir>\*` and a label per folder to Low, then the backup to Medium), and a
  Windows process start is nearly all of a call's 16-17 ms (measured on BEAST). Now:
  - the daemon sets `FF_CLAUDE_SLOT_HOMES` at once and fills the homes after connect and the tray, `SLOT_PARALLEL` (4) slots
    at a time, each child with `SLOT_BACKGROUND_MS` (30 min), never holding its event loop; a slot not ready yet keeps its
    agents in the shared home, as before. It logs a line per slot with its time;
  - a fresh stage is labelled with one icacls per folder (`labelTreeSync` `fresh` and `oneCall`: no reads, and `<dir>\*`
    takes the folders' inheritable label): 380 calls a slot instead of 960. Measured on BEAST (37-54% CPU from other work):
    one slot 18.2 s to 8.3 s, eight slots 145 s to 27 s;
  - one stage folder per slot, `<slot>.stage`, with a `state.json` (copied, given, labelled): a child ended part way leaves
    it, and the next try resumes it; one seed of a slot at a time (`<slot>.lock`, taken over from a gone process);
  - the daemon sweeps `slot-plugins` after each fill (`sweepSlotStages`, in a child): the `<slot>-XXXXXX` leftovers, stages
    of slots no longer listed and gone locks older than an hour, each labelled Medium top-down before removal; the backups
    `<slot>.replaced` stay. Only inside `<root>/tools-medium/slot-plugins`, refused when that is a link.
- **Labels set in a few processes (w8730).** A tools update that changed a plugin version re-seeded every slot, and each
  seed still started about 390 icacls processes (the fresh build to Low, the replaced plugins to Medium). On LothDesktop
  (2026-12-06, CPU near 100%, Defender scanning each start) a start took 2.5-3 s: one slot 6 min 45 s, the tools job of
  54 slots 48 minutes, refusing every machine update meanwhile. Now the labels are set by `machine/winLabel.cs` (built by
  `machine/csHelper.ts` to `tools-medium/bin/fflabel-<hash>.exe`; `labelHelper`, `helperBatch` in
  `server/transcriptLabels.ts`), which reads its calls on stdin and sets each with `SetSecurityInfo` (the label alone):
  - the fresh walk to Low names its calls first (it reads no label, and the stage is Medium while it does) and hands them
    all to one helper process, in the walk's bottom-up order;
  - the walk to Medium goes a level of the tree at a time: every folder of a level is labelled before any is read, then its
    entries' labels go to one process; each sub-folder is read again for a link before the next level;
  - the same calls as before, on the same targets: `<dir>\*` with `(OI)(CI)`, entries one by one in a folder holding a link
    or a trick name, which are never handed on. The helper opens each entry as itself (`FILE_FLAG_OPEN_REPARSE_POINT`) and
    fails on a reparse point; like icacls, it leaves a file given an `(OI)(CI)` label as it is (measured: icacls changes
    nothing on such a file; a file takes its label from its folder);
  - it stops at its first failure; the walk to Low then runs as a walk that is not fresh, with icacls, and a level of the
    walk to Medium is set by icacls call by call. A helper that does not build or start leaves everything to icacls.

  Measured on LothDesktop (2026-12-06, copy of slot agent2's plugins, 195 folders and 1,513 entries; CPU 96-100% from
  other work throughout): icacls 388 processes, 17-86 s a slot; the helper 15 processes, 3.4-4.1 s. The labels it leaves
  are the ones icacls leaves, entry by entry (`machine/winLabel.test.ts`: SDDL and icacls's display, twin trees).
- **Never through a worker's link (review w7394).** The worker can write its slot home, and the seed, carrySettings and the
  publish run outside every fence. So a slot's `settings.json` is read only when it is a plain file with one name
  (`readOwnJson`: opened with O_NOFOLLOW and non-blocking on macOS and Linux, checked on the open file); a link, a second
  hard link, a folder or a pipe there is moved to `settings.json.replaced-<time>` by the seed and the publish, and makes
  carrySettings say "not carried". Each write goes to a new name ('wx') and is renamed in, so a planted link is replaced,
  never written through; the carried marker is written 'wx' too. The seed checks its build folder is still its own
  before each copy, before it goes in and after (a link at its name is taken away, never followed or emptied; one
  standing there already stays and nothing is seeded). The publish takes away a slot's `plugins` that is a link before
  it installs. Left open: a swap in the moment between a check and the copy can still have Medium's plugin files copied
  where the link leads (never over a file: `errorOnExist`); the seed then says not seeded.
- **Never through a swapped slot folder (review w7400).** `ff-slots` is inside `claude/`, which every fence lets a worker
  write, so a worker could rename its slot folder and put a link to a folder outside the fence (the person's `~/.claude`)
  in its place after `ensureSlotHome`'s in-place check; every write after it (the carried settings, the `projects` link,
  the seed) would land there, with plugin paths back into the worker's folder. So those writes run in a child process
  whose working folder is the home (`inSlotHome`, `server/slotHomeChild.ts`, `fillSlotHome`), only when the home needs
  one of them (about 0.1 s). It first checks that `.` really is `<real claude>/ff-slots/<slot>` and refuses otherwise, then
  names every file relative to `.`. On macOS and Linux a working folder is the folder itself, wherever it is moved; on
  Windows a process's working folder and every folder above it cannot be renamed while it runs (measured on LothDesktop,
  ReFS, Node 24: EBUSY for the folder, EPERM for `ff-slots`). Never a chdir of the daemon or agent host itself: their
  threads spawn programs, which would start in the worker's folder. Left open, from w5616: the agent tools publish runs
  `claude plugin install` into a slot home for minutes after its own in-place check (handed up as its own request).
- **Who moves.** `agentClaudeEnv` starts a sandbox agent in its slot's home only with `on` and `slotHomeReady`: its plugins
  installed, every plugin on the shared home's version, and `projects` leading to the shared one. Otherwise the agent
  starts in the shared home, as before. Medium agents stay in `claude-medium`; the daemon and the usage probe are
  unchanged.
- **The switch.** `daemon.json` `slotClaudeHome` (`ops_worker machine_update slot_claude_home`, `install.sh
  --slot-claude-home`, `install.ps1 -SlotClaudeHome`), read at the daemon's start, which sets `FF_CLAUDE_SLOT_HOMES` for
  its agent hosts. `warn` makes and fills the homes and moves no agent; `on` moves them; `off` (the default) makes nothing
  and moves nobody. Every OS takes it.
- **Filled at once.** The daemon makes the homes at its start, but only an agent tools publish puts their plugins in, and
  the rollout's publish runs before a settings update: LothDesktop's five homes were made at 19:37:23Z with none (w7070).
  So `machine_update` with `slot_claude_home warn` or `on` runs the tools publish after a good update
  (`server/opsWorker.ts` `slotHomeTools`): over the daemon's link the portal sends the tools job and a second
  `[machine update]` message with its outcome; by ssh the worker's job names the installer's tools form to run once the
  daemon is online. A tools run that fails is a WARNING; the update stands and the next deploy's publish fills them.
- **Rollout.** LothDesktop first (lothsahn: "Prototype worker changes in LothDesktop for now."): warn there, then `on`
  once the warn lines and the homes' plugins were read, by a daemon update and never a restart of LothDesktop itself;
  then warn and `on` on every other machine, macOS, Linux and Windows alike, until every worker runs `on`. The enforce change (each slot's
  fence closed to the other slots' homes) is a separate PR with an unattended recovery and lothsahn's go.
- **Way back.** `slot_claude_home off` and a daemon restart: new agents start in the shared home, and no home is made
  or seeded (`server/w7392SlotSeed.test.ts` "off (the way back"). The slot homes stay on
  disk (about 25 MB each) and their transcripts were never in them.

## A worker's own home and configs (w7343, every OS)

r411 (the LothDesktop read-log tally for w6599) found sandbox workers reading the person's profile on every command:
`.netrc`/`_netrc` on each https fetch, `.npmrc`, `.gitconfig`, gh's config, the user Temp folder, PATH probes of the
profile's folders. `daemon.json` `workerIsolation` moves those into the worker root, per sandbox. Its value names
parts joined by `+`, each its own switch (server/workerIsolation.ts):

- **configs.** The agent host makes `<root>/home/workers/<sandbox>/` before the agent starts (outside every fence). It makes
  each folder one level at a time and looks at each part first: a link or a file where a folder goes stops it before
  anything is made, so a junction a worker plants in its home never gets the host to make a folder elsewhere. It writes a fresh `.gitconfig` there: the portal's commit identity, `safe.directory`
  under the root and the LFS filters. It also makes an empty `.npmrc` (kept if the worker edits it) and a `.config/gh`
  folder. The agent gets `GIT_CONFIG_GLOBAL`, `NPM_CONFIG_USERCONFIG`, `GH_CONFIG_DIR` (only when a vault token or the
  GitHub App answers gh, and not when the launch already names the machine login's folder), `GIT_CEILING_DIRECTORIES` at the root, `FF_SYSTEM_TMPDIR` at its own temp folder, and
  `VSCMD_SKIP_SENDTELEMETRY=1` on Windows (MSVC's vctip opened the user certificate store). With no identity from the
  portal, `GIT_CONFIG_GLOBAL` is left unset, so commits keep an author. Stdio MCP servers get the agent's TMP, TEMP and
  TMPDIR, and their own env still wins (the Unity MCP server sets its own home). Nothing of the person's is copied.
- **home.** This part includes configs. It sets `HOME` (and `USERPROFILE`, `HOMEDRIVE` and `HOMEPATH` on Windows) to that
  folder, so curl, git-lfs and the rest stop looking for a netrc in the person's profile. `RUSTUP_HOME` is the
  installer's pinned Rust in the root (w7393; w7004 and w7183 place it: `<root>\tools\rust\rustup` on Windows,
  `<root>/daemon/rust-<toolchain>/rustup` on macOS and Linux), found from the daemon's `FF_PINNED_RUST_BIN`, with its
  `rustup` put on PATH right after that toolchain's `bin`; `CARGO_HOME` stays the daemon's `<root>/cache/cargo`. The
  RUSTUP_HOME it had before (one set outside the root, else the person's `~/.rustup` when it exists) is kept in
  `FF_RUSTUP_HOME_BEFORE`, for the launch log line only. Workers cannot write the pinned copy, so for a checkout that asks
  for another toolchain `ffu-slot take` unsets RUSTUP_HOME, with a WARNING: rustup installs it in the worker's own home in
  the root (`<root>/home/workers/<worker>/.rustup`, about 600 MB a toolchain), never in the person's `~/.rustup`, which is
  outside the root and, on Windows, unlabelled and so Medium: a Low worker is refused there (w7476). By hand, for a
  `rustup target add` or the like, the same: `unset RUSTUP_HOME`. Not one shared home in the root: rustup has no lock for
  two installs into one home at once (rust-lang/rustup#988). A RUSTUP_HOME
  already inside the root is left as it is. Where no pinned Rust is placed, `~/.rustup` stays named outright as before
  and the agent host logs a `worker isolation: RUSTUP_HOME stays at the person's ...` line. The other tool folders that
  default under HOME and exist in the person's home stay where they are, named outright, since the root holds no copy of
  them: `PYENV_ROOT`, `NVM_DIR` and `UV_PYTHON_INSTALL_DIR` (uv's managed Pythons, docs/worker-root.md 2.8) on macOS and
  Linux. A launch with no `CLAUDE_CONFIG_DIR` (the legacy `~/.claude`)
  keeps its HOME, since Claude Code would otherwise lose its plugins and login. So does a launch with no commit identity
  from the portal: git would read the generated gitconfig, which then has no `[user]`. The person's shell startup files
  (`.bashrc`, `.zshrc`) are not read under the new HOME, so PATH that only they set (brew's shellenv, `pyenv init`,
  `nvm.sh`) is missing unless the daemon's own PATH has it: the rollout checks `which python3 node uv cargo` (and `brew`
  on macOS) in a worker's Bash tool. ssh is not moved (out of scope; OpenSSH
  reads the account's home). Unity's per-user caches are not moved either: the editor's own launch sets its home
  (machine/unity.ts).
- **path.** PATH entries under the person's home move to the end, once each, and duplicates go. Nothing is dropped:
  python3 (WindowsApps), claude (Roaming\npm), ffdiscord (.local\bin) and ffmpeg (WinGet) still come from there on
  LothDesktop, so a command found in the worker root or the system is found there first.

Claude Code itself: `slotClaudeHome on` (above) gives each slot its own `CLAUDE_CONFIG_DIR`. Every launch already runs with
`<root>/claude` instead of `~/.claude` once its plugins are in (w5305).

PowerShell: Claude Code's PowerShell tool and every FF Factory spawn already pass `-NoProfile` (measured in Claude Code's
bundle and in this repo). Windows PowerShell 5.1 always puts the person's `Documents\WindowsPowerShell\Modules` first on
the module path, even when `PSModulePath` is set and USERPROFILE is moved (measured on LothDesktop, 2026-12-01). Module
lookups there cannot be moved by an environment variable.

Searches: the Grep and Glob tools are refused inside any home folder's application data: `C:\Users\*\AppData` on
Windows, and `~/Library`, `~/.config`, `~/.local` and `~/.cache` of any user on macOS and Linux
(server/wholeDiskSearch.ts, always on, like the whole-disk refusal). The game's data (`Never Games`), Unity's and the
player's logs and crash reports (`AppData\Local\Temp\Never Games`), a Steam install's `steamapps` on macOS and Linux,
the worker root, the sandbox and the temp folder stay searchable.

- **The switch.** `daemon.json` `workerIsolation`: `off` (the default), `configs`, `home`, `path`, `configs+path`
  or `home+path` (`home` carries configs). One word each, so the installers and the ssh route carry it unquoted, as they
  carry every other switch. Set it with `ops_worker machine_update worker_isolation`, `install.ps1 -Update
  -WorkerIsolation home` or `install.sh --worker-isolation home`. The daemon passes it to its agent hosts at start
  (FF_WORKER_ISOLATION), and new launches read it; running agents keep theirs.
- **Rollout.** LothDesktop first: configs, then home, then path, each checked with a real worker session (Claude auth,
  gh, git push, npm, python) and a read-log tally. Then every other machine.
- **Way back.** `worker_isolation off` (or the parts without the one that broke) and a daemon update: the next launch
  runs as before. The homes stay on disk (a few KB each). An agent host already running keeps the setting it inherited when
  it started (it reads FF_WORKER_ISOLATION from its own environment), and a daemon update adopts running hosts: the
  launches they still make keep the old setting until those hosts end, so a revert reaches only agents started after it.

## The sandboxes root (w11589, Windows)

A Windows worker could make files and folders directly in `<root>\sandboxes` and in `sandboxes\agent-work`, beside the other
workers' folders (seen on LothDesktop, 2026-12-26). It affects every fenced worker of every project, the main portal's too.

**Why it was open.** The root carries the label `(OI)(CI)low` (`labelLow`). The `(OI)(CI)` part is needed: what the daemon makes
there must be Low, or its worker could not write it. The same label also makes the root itself Low, which nothing needs.

**What it allowed** (measured on beast with a worker's own token, in a scratch tree with the same label): making a file, a folder or
a junction in the root, renaming a neighbour's folder, and deleting it. A worker could so take the name of the next light folder
or slot, or put a junction there, before the daemon did.

**The setting**: daemon.json `sandboxRootLock`, read when the daemon starts; `ops_worker machine_update sandbox_root_lock` sets it.
It acts on Windows only: integrity labels exist nowhere else, and macOS and Linux fence by path.

| value | what it does |
|---|---|
| `off` | the old label; no audit. The way back |
| `warn` (default) | the old label; the audit below counts what `on` would refuse |
| `on` | the label becomes inherit-only (`(OI)(CI)(IO)low`): the folder itself counts as Medium, so a worker makes and renames nothing in it, while what the daemon makes there is still Low |

`on` changes the label of two folders and walks nothing inside them. The daemon then proves it with a Low program: refused in both
folders, and still writing in a folder made in each. If either fails, the old label goes back, the log says `sandbox root lock:
WARNING: NOT on`, and workers run as before: this lock never holds a worker. A project daemon that starts its own children at
Low (`childFenceMode: on`) makes its folders at Low itself, so `on` acts as `warn` there and says so.

**The audit** (`warn` and `on`) reads the names in the two folders each minute and deletes nothing. It counts names no daemon makes,
and folders that changed with no new name left (something was made and gone between two looks). It cannot tell who made a name
that looks like a slot or a light folder. A Unity test clone beside a sandbox (`<sandbox>_clone_<n>`) counts, since `on` would
refuse it.

**When to switch to `on`.** Read `portal_logs` with source `cleanup` for `sandbox root audit (w11589, warn)`; each Windows computer sends
one at least every 6 hours, so a missing line is not a zero. Switch when, over 48 hours of ordinary work, every line of that
computer says `0 new name(s) no daemon makes, 0 made and gone between two looks, 0 looks failed`, or each count is explained.
Another daemon's start on the same computer makes and removes a probe folder, which counts once as made and gone. Switch one
computer first and look for its `sandbox root lock: on: ... (checked at Low)` line.

**What `on` does not close.** Windows allows a delete by the rights on the folder being deleted as well as by those on its parent,
and a neighbour's folder is Low like the worker. So a worker can still delete a neighbour's folder and write inside it. Fencing
workers from each other is the per-slot fence's job, which Windows does not have. `<root>\ffu-sandboxes` (the FFU slots) has
a setting of its own, next.

Tests: `machine/sandboxRootLock.test.ts`; `machine/sandboxRootLockWin.test.ts` with real labels and a Low program, on the Windows runner.

### The ffu slots' folder (w11592, Windows)

`<root>\ffu-sandboxes` had the same hole for the same reason: a worker could make a file, a folder or a junction beside the ffu
slots, or rename another worker's slot. daemon.json `ffuSlotsLock` closes it with the same label and the same check at Low, set by
`ops_worker machine_update ffu_slots_lock` and read when the daemon starts:

| value | what it does |
|---|---|
| `off` | the old label; no audit. The way back |
| `warn` (default) | the old label; the audit below counts what `on` would refuse |
| `on` | only the daemon makes and renames things in the folder. What it makes there is still Low, so a worker builds, commits and pushes in its slot as before |

**It is a setting of its own** because it rests on another one: only under `ffuSlotLease` (`on` or `start`) does the daemon make,
rename and record the slots. With the lease off a worker's own `ffu-slot` does that at Low, so `on` then acts as `warn` and the log
says so. It does the same on a project daemon that starts its own children at Low.

**`ffu-slot` while the daemon restarts.** With the folder open, a take, release, leave or sweep that cannot reach the daemon runs in
the worker's own process. With it closed that cannot work, so `ffu-slot` asks the daemon again for up to 5 minutes, then ends with
exit 3, having changed nothing. It finds out from the folder itself, so running agents need no restart when the setting changes.

**The audit** (`warn` and `on`) sends `ffu slots audit (w11592, <mode>, lease on|off)` lines to the clean-up log, at least every
6 hours. They count:

- names no daemon makes. A watch on the folder catches those made and gone between two looks; the folder's own modified time says
  nothing here, since the daemon's lock changes it all day.
- `ffu-slot` runs in a worker's own process, from `ffu-sandboxes\own-runs.log` (the daemon makes the file, each such run adds a
  line). Runs "that never asked the daemon" are those `on` would break: an agent started before the lease was on. Runs "while it
  was away" are those `on` makes wait. The first line after a daemon's start counts the last 48 hours.

**When to switch to `on`.** Read `portal_logs` with source `cleanup` for `ffu slots audit (w11592, warn, lease on)`. Switch a computer
when, over 48 hours in which its workers took and released slots, every line says `0 new name(s) no daemon makes, 0 ffu-slot run(s)
that never asked the daemon` and `0 looks failed`, or each count is explained. Any number "while it was away" is fine. A name in
the first line that stays (beast has an old `soak-bin`) is no obstacle: `on` removes nothing. Switch one computer first, look for
its `ffu slots lock: on: ... (checked at Low)` line, and see one take and one release there exit 0.

**What `on` does not close.** As above, a worker can still delete or write inside another worker's slot. The shared clone, the slot
table and the lock's line in the folder are Low too, so a worker can still change them: a slot's commits are written to that clone.

Tests: `machine/ffuSlotsLock.test.ts`; `server/ffuSlotLease.test.ts` (the wait); `machine/ffuSlotsLockWin.test.ts` with real labels, a Low
program and the real take and release, on the Windows runner.

## Known limits

- **Linux is warn-only until its kernel has Landlock ABI 9 (Linux 7.1)** (w5748, w6443). Below it a fenced run reaches
  systemd's own sockets (`systemd-run --user` runs a job outside the lock), the session bus (the Secret Service, where
  the gh login is kept), GNOME keyring and the ssh and gpg agents: biscuit (Ubuntu 26.04, 7.0.0-38, ABI 8) measured all
  12 reachable. So `on` enforces nothing there and says why. Once Ubuntu ships 7.1 the denies take effect and `on` with
  them. `live w5748 enforce` (server/w5748OwnerSockets.test.ts) is the check to run there first: it skips below ABI 9
  and has never run.
- **Linux without Landlock**: the write lock's probe fails and sandbox workers are held (w5555), and the read probe has
  no fence to run under, so it logs `no worker fence runs here ...` and `on` enforces nothing (a warn, never a lockout).
- **Preferences through cfprefsd** (EditorPrefs, PlayerPrefs, `defaults write`) are written by cfprefsd, outside the
  sandbox, so the file rules never see them: from inside the fence a `defaults write` of a new domain made its plist in
  `~/Library/Preferences` (measured on m5). daemon.json `"workerPrefFence": true` adds `(deny user-preference-write)`
  (`PREF_RULES`, w5659), once the daemon restarts (the fence is decided once per daemon process). Measured on m5, macOS 26.4:
  - cfprefsd lets a write through when the client may write preferences **or** the plist's file. The rule therefore works
    only with the file deny of `~/Library/Preferences`: together, a fenced `defaults write com.<new>` exits 1 ("Could
    not write domain") and makes no plist. The rule alone did not refuse it.
  - Reads still work (`defaults read com.unity3d.UnityEditor5.x` gave the same lines as unfenced).
  - Unity is not hurt: a batch Unity under the profile with the rule compiled, passed `SimulationRateConstantsTest` 31/31
    and the PlayMode `PlayModeTestsWriteNoQuitSavesTest`, while cfprefsd rejected 66 of its EditorPrefs and PlayerPrefs
    writes. A refused EditorPrefs write is silent to Unity, so a worker's batch run no longer changes the user's
    EditorPrefs, such as Burst's on/off (w5270).
  - The daemon's own writes (App Nap, Burst's EditorPref) run outside the fence and are untouched.
  - **No warn-only form exists on macOS.** The sandbox logs nothing for a rule, neither for an allow `(with report)` nor for
    a deny, and `(trace ...)` writes no file (measured). Only cfprefsd logs each refusal: `log show --predicate
    'eventMessage CONTAINS "rejecting write"'`, run from outside the fence. So the switch is off until it is enforced.
  - The Keychain goes through securityd and stays open.
- **The macOS sandbox reports nothing**: on m5 (macOS 26.4), no `Sandbox:` unified-log line and no kernel `deny(1)` line
  were found for any refused write in 3 h of fenced workers being refused (measured, w5659). Evidence of a refusal is the
  tool's own error (EPERM, "Operation not permitted").
- **A licensing client a fenced editor starts stays fenced** after the editor exits, and a later unfenced editor may talk
  to it. It still writes only where the profile allows, which is where it needs to (measured: the licence resolved).
- **Unity's fixed `/tmp` names**: a new Unity version that adds one fails until the profile allows it; the failure is
  loud (the editor aborts or a step fails with EPERM), and the fix is one line here.
- `sandbox-exec` is marked deprecated by Apple but ships in macOS 26.4 and is what Chromium, Bazel and Claude Code's own
  sandbox use.
- **A fenced worker cannot test a profile with a nested `sandbox-exec`**: it is refused ("sandbox_apply: Operation not
  permitted", measured on m5, w5616). Probe under the worker's own fence instead, against a path outside the root that
  it may read (open read-only; never `$HOME`, which is the worker home inside the root, so an append makes a file there).
- A person's own editor and the daemon are never fenced.
- **Sandbox editors** the daemon starts on a Mac run under this profile, warn-only unless daemon.json says
  `"editorFence": true` (w5630; docs/worker-root.md 4.1, "macOS: sandbox editors start under the workers' Seatbelt
  profile"). Their HOME moves to `<root>/home`, so Unity's `~/Library` writes land in the root.

## Signals and launchd jobs (w5562)

lothsahn (w5562): "probe, then block signals and launchctl/systemd-run escapes on Mac and Linux". From the rogue-worker
audit w5451, items 22 and 23.

- **Signals.** Before w5562 a fenced worker could signal any process of its user: on m5, 2026-11-25, `kill -0` from
  inside the fence reached the daemon's agent host and Finder (only launchd, pid 1, answered EPERM). The profile now ends
  with `(deny signal)` and `(allow signal (target self) (target children) (target same-sandbox))` (`SIGNAL_RULES` in
  `server/workerFence.ts`): a worker signals itself and what it started, which inherits its sandbox, and nothing else.
  Signal 0 counts, so a liveness check of an outside process answers EPERM, which our checks read as alive
  (`isAlive` in `machine/unitySlots.ts`, `bench_queue.py`, `player_slots.py`). What a worker needs ended outside its tree
  (its editor, a daemon job) goes through the daemon (`mcp__machine__unity`, `unity-slot`), as before.
- **launchd jobs.** No rule is needed: launchd refuses job submission from a sandboxed caller. Measured on m5 from inside
  the fence (2026-11-25): `launchctl submit -l <label> -- <cmd>` exits 1 ("Operation not permitted"),
  `launchctl bootstrap gui/<uid> <plist>` fails "5: Input/output error", and neither job ever ran. That goes over the
  bootstrap port, not a `mach-lookup` name a profile could deny.
- Still open: `open`/LaunchServices and Apple events (`osascript` telling Terminal to run a script) start programs
  outside the fence; untried.

## Setuid programs: ps, top (w5397)

macOS refuses to exec a setuid program inside the sandbox, unless the profile lets that one program out of it
(`(allow process-exec* (with no-sandbox) (literal "/bin/ps"))`, measured on macOS 26 in w11622; the worker fence does not): on m5 (2026-11-24, w5393) a
fenced agent's `ps -x -o pid=` gave "operation not permitted: ps", and `ff-leftovers list` and `end` died on
"spawn EPERM". `/bin/ps` and `top` are setuid root; `pgrep`, `lsof` and `kill` are not and work. KERN_PROCARGS2
(sysctl) works too, but hides the environment of Apple's own binaries (`/bin/zsh`, `/bin/sleep`: 0 entries, measured),
and ff-leftovers finds a process's session by `FF_SESSION_ID` in its environment, so that is not enough.

So the daemon, outside the fence, reads for the worker (`machine/procsBroker.ts`): the worker writes
`<FF_UNITY_SLOTS>/procs/ask-<id>.json` (`procs`, `env`, `inspect` or `census`, with pids and `who`), the daemon answers
`ans-<id>.json` within 250 ms. It answers only those fixed reads and never runs or ends anything for a worker;
ff-leftovers ends its own processes with kill(2). A worker tries its own `ps` first and asks only when the exec is
refused, so an unfenced worker works as before. What a worker uses in place of `ps` (w11653): `ff-leftovers list` for its own
processes, `ff-leftovers end <pid>` to end one of them, `pgrep -fl <name>` or `lsof -p <pid>` for a look. `stopTree` (unity-slot) falls back to `pgrep -P` when `ps` prints nothing.

Each worker sees only its own processes (w5558, the rogue-worker audit w5451 item 32). The ask names `who`: the
worker's session (`FF_SESSION_ID`) and the asking pid; the daemon refuses it unless that pid runs and the nearest process
on its parent chain that carries a session carries that one (`sessionScope` in `machine/leftovers.ts`). `procs`, `env`
and `inspect` then cover the session's processes (by `FF_SESSION_ID`, or its shells' process groups for an Apple program,
w5401), what they run that carries no other session, and their parents without environment; no other process's
environment is ever answered. The one worker read that needs more is the clean-up's KEEP check (`ff-leftovers folders`,
`check`, `remove`, `remove-slot`: does anyone build in, play from or run in this slot, sandbox or runner folder?):
`census` gives the pid, parent and command line of the processes whose command line names the install folder or an agent
host, with no environment; without a known install folder it answers nothing, and the clean-up keeps. Limit: a worker
that sets out to lie can name another live worker's pid and session (same user; it can read a node process's
environment itself through KERN_PROCARGS2); the check stops the broker handing every worker the whole machine, not a
determined forger. The broker runs only on macOS: elsewhere there is no worker fence, a worker runs its own `ps`
(Linux `/proc`, Windows CIM) as the same user, and the daemon hands it nothing.

zsh writes heredocs under `TMPPREFIX` (default `/tmp/zsh`), refused by the fence ("can't create temp file for here
document"). An agent's own temp folder sets `TMPPREFIX=<root>/tmp/ffa-<id>/zsh` on every OS (w5616); the fence's
environment sets `TMPPREFIX=<root>/tmp/zsh` only for a launch without one.

## The agents' PATH folders (w5863, w5899, macOS and Linux)

Every agent the daemon starts, fenced or not, finds the daemon's shims first on its PATH (`machine/daemon.ts` slotEnv):
unity-slot, ff-pr, ff-leftovers, ffu-slot and the python shim. Off Windows they lived in the Unity slots mailbox's `bin`
(`machine/unitySlots.ts` installShims), and both fences let a worker write the whole mailbox (Landlock `--rw <mailbox>`
in `machine/writeLock.ts`, Seatbelt's extraWritable in `server/workerFence.ts`): a fenced worker could replace `ff-pr`
and have it run outside the fence in the next unfenced agent. Windows moved its shims to `<root>/tools/shims` (w5838), then to `<root>/tools-medium/shims`, the name used here too (w6101).

With the path fence **on** (w5899, the default) the shims live in `<root>/tools-medium/shims` (`enforcedShimDir` in
`machine/pathFence.ts`), a folder both fences already keep read-only (`LOCKED_CHILDREN`, `READ_ONLY_IN_ROOT`), so no
fence rule changes, and every agent started from then on has it first on its PATH. A deny of `bin` alone is not
possible on Linux: Landlock only grants, and workers make `req-*` files directly in the mailbox, so it cannot be granted
child by child. `<root>/tools/node` is not part of it off Windows: no agent runs it there (`server/agentNode.ts`
agentNodePathDir is Windows only).

Two more holes, from w5872's review:

- **Agents started before the move.** Agent hosts outlive a daemon restart, each with the PATH it started with, so
  they still run the mailbox's `bin` first, which a worker can still write or make again, with any name (`git`,
  `node`). Each host now records its PATH in its `place.json` (`machine/agentHost.ts` hostsWithPathDir; a host with no
  record is older, and counts). While one runs, `guardOldShimBin` makes that folder one symbolic link to
  `<root>/tools-medium/shims` (w6063's review), so those agents run the daemon's own shims and a write through the
  link is refused by the fence. On every change it sees at `bin` in the mailbox, and every minute, anything else there
  (a folder, a planted file, a link elsewhere, there before the daemon started or made since) is renamed into
  `<root>/tools-medium/quarantine`, which workers cannot write, and removed there, then the link is made again;
  `path fence: undid a change ...` in the daemon's log. It never deletes through a path a worker can swap: a `bin`
  swapped for a link to another folder moves as the link, and the folder it named is left alone. When none runs, the
  link goes the same way (`path fence: removed the old shims folder ...`). A worker that swaps the link for its own
  folder wins until it is undone: a narrow race, for those older agents only.
- **chmod is not a write to Landlock** (w6074's review, measured on biscuit). A fenced worker can change modes where
  it cannot write. Two holes followed, both closed in `machine/pathFence.ts`:
  - **A folder at `bin` set to 555.** Moving a folder to another parent needs write on the folder itself (its `..`), so
    the rename into the quarantine failed for good, and older agents ran the planted `ff-pr`. The guard now opens the
    folder without following a link and `fchmod`s it to 0700 before each rename (`ownFolderMode`), retrying a few
    times, and makes folders in the quarantine writable before removing them. A failure is logged once an hour by its
    error code, not its message, which names a new quarantine path each try.
  - **The real shims.** `chmod 000 ff-pr` in `tools-medium/shims` took ff-pr from every agent, and `chmod 500` on the
    folder made the daemon's next `writeShims` fail, and so fall back to warn. Before writing them the daemon gives the
    folder 0755 and each file in it owner read and write again (`readyShimDir`). While it runs, `guardShimModes` puts
    back the modes it wrote, on every change it sees there and every minute, logged as `path fence: put back the mode
    ...`. A worker still wins the moment before that.
  - **One folder up** (w6080's review, measured on biscuit). `chmod 500` of `tools-medium/quarantine` stopped every
    rename into it, so a worker's folder stayed at `bin` (P12). `chmod 000` of `tools-medium`, or 555 before the shims
    folder exists (a first deploy), made `writeShims` fail at start (P13r, P15), and the fallback to warn then wrote the
    shims into the mailbox's `bin`, which workers write, so their own `ff-pr` ran. Now each eviction gives the mailbox
    owner rwx, `tools-medium` 0755 and the quarantine 0700 first; `readyShimDir` and `guardShimModes` cover
    `tools-medium` as well as the shims folder; and in `on` there is no fallback into the mailbox at all (below). A
    folder whose owner may not read it cannot be opened, even by its owner: then a real folder gets owner rwx back by
    path, and the handle opened after is refused if it is not the folder looked at.
  - **After w6103's review** (w6144). That chmod by path follows a link a worker swaps in after the look; on macOS,
    where Seatbelt refuses a worker's own chmod, it is `/bin/chmod -h` (fchmodat with AT_SYMLINK_NOFOLLOW), since no
    open of a folder at 000 succeeds there (O_EVTONLY and O_SYMLINK included, measured on m5) and Node's `lchmodSync`
    opens for writing (EISDIR on a folder). Linux has no such call for a folder, and Landlock lets the worker chmod
    the target itself anyway. Each eviction gives the root and the mailbox owner rwx before it looks at `bin`: in a
    mailbox at 000 the look itself failed and `bin` was never mended. When the start write failed and the minute's
    retry writes the shims later (`retryShimWrite`), `guardShimModes` learns their modes then; it had none to guard.
  - Other locked folders (`secrets`, the daemon's) can be made unreadable the same way: a denial of service, not a way
    to run code, and not covered here.
- **Grants add up.** A `writeLockExtra` (or `extraRoots`) folder that holds a locked one, or sits in one (the root,
  `tools-medium`, the shims), would open it again on Linux; `writeLockArgs` leaves it out and the daemon logs `write
  lock: left out the extra writable folder ...`. On macOS Seatbelt's later deny already wins.

The switch is the daemon setting `pathFence`: `on` (unset is `on`), `warn` (w5863's stage: the shims stay in the
mailbox, and each change there the daemon did not make is logged, `path fence (warn): ...`, once per name per hour) or
`off` (in the mailbox, unwatched). Set it from anywhere with `ops_worker machine_update path_fence off`, so recovery
needs nobody at the machine: the daemon then writes the shims to the mailbox again, and new agents get that on their
PATH. If the daemon cannot write `tools-medium/shims`, it stays in `on`: agents run whatever shims are there, the guards run, the write is tried again each minute, and the log line names `path_fence off` as the recovery. It never falls back to the mailbox's `bin`, which fenced workers write (w6080). In off and warn, a link the guard left at `bin` is taken away before the shims are written there, so they go into a real folder.

Proof (`server/pathFence.test.ts`, live on Linux with Landlock): under the lock a sandbox worker runs with, in
`<root>/tools-medium/shims` the shim runs from PATH while an overwrite, append, truncate, new file, remove, rename in or
out, or a move of the folder is refused, also with an extra writable folder over the root; the old folder's guard
undoes a planted name, a changed shim or mode, a hard link, the folder made again and a link in its place, then
removes the folder once no older agent runs. On macOS the Seatbelt deny of `tools-medium` is checked in the profile
text.
