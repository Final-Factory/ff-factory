# Sandbox disk size: where it goes and how to shrink it (w1576)

lothsahn, 2026-10-19: "Can you have a worker look into how we can drastically shrink the size of a workspace? There are
a ton of files in the workspace and I don't know if they're all actually needed or used."

**TL;DR:** A game sandbox on LothDesktop takes 24 to 33 GB, and almost none of it is shared on disk. The drive is a ReFS
Dev Drive, so identical bytes could be stored once, but they are not: of the 174 GB the sandboxes, the Library seed, the
player slots and `tmp` hold on disk, **134 GB is byte-identical copies of files stored elsewhere on the same drive**
(measured). Re-sharing those copies as block clones is the drastic cut: it brings a sandbox to its own changes, about 4
to 10 GB, without deleting anything a worker uses. Windows' own ReFS deduplication does that with no code, and it is
present on LothDesktop, but it needs an administrator and Microsoft documents it for Windows Server and Azure Local, not
Windows 11. The rest (leaving proof videos and FMOD source audio out of sandboxes, trimming build caches on release,
deleting unused assets) is worth 1 to 8 GB a sandbox each.

**What was done, and what it measured:** "Results (phase 2, 2026-10-19)" at the end. ReFS deduplication runs on V:,
which gained 132 GB of free space, and each sandbox now holds 4.6 to 8.2 GB alone.

Measured on LothDesktop on 2026-10-19 between 21:50 and 22:40 UTC, read-only, while workers ran. Sizes are GiB
(2^30 bytes), written GB. "Measured" means a number from the tools below. "Sourced" means a vendor doc. "Estimate" means
my own inference.

## How it was measured

- **Logical sizes:** a walk of every file under `V:\ffw\sandboxes\slot{1,2,3,5,6}`, `V:\ffw\seed`, `V:\ffw\players` and
  `V:\ffw\tmp`.
- **Real disk use:** every file's cluster map (`FSCTL_GET_RETRIEVAL_POINTERS`, 1,058,255 extents, 4 KiB clusters). A
  cluster two files point at is a block clone, stored once. The union of all clusters is the real use. A root's
  *exclusive* GB is the clusters no other root points at, which is what deleting that root would free.
- **Duplicates:** every file of 64 KiB or more, grouped by size and then by a BLAKE2b hash. "Duplicate bytes" counts
  every copy after the first. It is a lower bound for what block-level dedup finds.
- **Copy-engine test:** a test of whether `Copy-Item` and `robocopy` block-clone on V: today. Both do: three copies of
  one file share every cluster (measured).
- **Not measured:**
  - The root's own clone, `V:\ffw\repo`. It is protected from workers. Its `.git/lfs` store holds at least one more copy
    of the 8.5 GB of LFS files.
  - BEAST. This worker had no route there.
- **Scripts:** in the w1576 worker's temp folder (`Phys.cs`, `dups.py`). They were not kept. w6291 rewrote the
  cluster-map measurement and kept it: `scripts/disk-usage/diskuse.ps1` (with `DiskUse.cs`). It is read-only. It prints
  logical, physical (the union of the clusters) and exclusive GB per folder, plus their union. Usage:
  `powershell -File scripts\disk-usage\diskuse.ps1 -Children V:\ffw` (it always skips `steam` and `secrets`, and names the folders it cannot list), or
  `-Folders a,b`. On LothDesktop on 2026-11-27 it walked all of `V:\ffw` (4.0 M files) in 391 to 642 s, measured.
  `du` of `V:\ffw\tmp` alone ran past 500 s, and it counts every clone again: 502.7 GB logical against 314.1 GB
  physical. `players` was 9.56 GB physical but only 2.55 GB exclusive, because its slots hard-link the builds in
  `player-cache`.

## Space no folder holds (w6552)

On ReFS, "used" (df, `DriveInfo`) is more than the files. diskuse.ps1 now ends with the split:
`Used 288.6 GB = folders measured 249.2 GB + ReFS metadata 17.6 GB + not in them 21.8 GB`, then the folders it did not
measure (LothDesktop, 2026-11-27 22:46Z, measured). Before w6552 the gap people quoted (31.0, 44.7 and 39.2 GB in w6530)
had the metadata in it.

- **ReFS metadata: 14.8 to 20.5 GB on 2026-11-27, the largest part and the part that swings.** `fsutil volume diskfree V:`
  prints it without elevation ("Total metadata bytes"). The ReFS log keeps its history: event 142 in
  `Microsoft-Windows-ReFS/Operational` (readable by a worker) gives available, reserved, metadata and used clusters about
  once an hour ("Used clusters" includes metadata and reserved; "GB" there is GiB). Over 1,126 events since 2026-11-18,
  metadata ranged 2.8 to 20.5 GB. On 11-27 it rose from 14.8 GB (14:26Z) to 20.5 GB (21:32Z) and fell back to 17.4 GB
  (22:32Z), measured. Block clones and dedup keep their reference counts in metadata, so a day of cloning sandboxes grows
  it (a guess at the cause; the numbers are measured).
- **Reserved clusters: 1.5 to 2.8 GB on a normal hour, 7.4 GB at most.** ReFS holds them for writes in flight and frees
  not yet done. This is the "deferred free": it is small and clears within the hour.
- **Not measured from a worker, about 13 to 22 GB** (the rest, minus reserved): `steam` and `secrets` (excluded by rule),
  `V:\ffw\daemon` and `V:\ffw\tmp-daemon` (the daemon's own temp folder, w6000; a worker cannot list either),
  `System Volume Information` (shadow copies), files deleted while a process still holds them open, three folders inside
  `tmp` that the walk could not open, and what changed during the walk (8 to 9 minutes; free moved 0.8 GB during one).
  The recycle bin `V:\$RECYCLE.BIN` held 0.14 GB. Sizing these needs an elevated look (below).
- **trim and compact do not touch it.** `ffsb-helper-trim` and `-compact` hand free space inside V: back to the VHDX's
  host drive (self-recovery.md); they never lower V:'s own "used".

The elevated look, read-only, on LothDesktop as an administrator:

1. `vssadmin list shadowstorage /for=V:` and `vssadmin list shadows /for=V:`: shadow copies of V: live in its
   System Volume Information; a worker gets "Initialization failure" from `Win32_ShadowStorage`.
2. The size of everything a worker cannot open, physical clusters, from an elevated shell:
   `powershell -File scripts\disk-usage\diskuse.ps1 -Folders "V:\System Volume Information,V:\ffw\daemon,V:\ffw\tmp-daemon,V:\ffw\steam,V:\ffw\secrets"`.
   Sizes only; nothing is opened for reading. If System Volume Information still answers "Access is denied", run it as
   SYSTEM (an administrator alone may not list it).
3. Files deleted but still open: `handle64.exe -accepteula -nobanner V:\` (Sysinternals), then the paths that no longer
   exist (`Test-Path` false) with their processes. On NTFS they show under `\$Extend\$Deleted`; on ReFS that is not
   checked yet.
4. Dedup state: `Get-ReFSDedupStatus -Volume V:` and `Get-ReFSDedupSchedule -Volume V:`. The daily job failed on
   2026-11-26 08:00Z after 2 s with 0x80070015 ("device not ready"), three hours after V: was dismounted and mounted again
   at its grow from 343.5 to 386.5 GB, and the log shows no job since (ReFsDedupSvc events, measured 2026-11-27 22:40Z).

## Where a sandbox's disk goes

The drive: 300 GB, 105 to 107 GB free during the study (measured). The roots below hold 174.3 GB on disk (measured).
The other ~18 GB in use is the root's clone, `nightly` and the system (estimate: used minus measured).

| Root | Logical GB | Exclusive on disk GB | Byte-identical to a copy elsewhere GB |
|---|---|---|---|
| slot1 | 23.8 | 21.6 | 10.0 (the first copy of the tracked tree was counted here) |
| slot2 | 32.8 | 30.8 | 22.5 |
| slot3 | 25.0 | 22.7 | 21.0 |
| slot5 | 26.2 | 22.9 | 22.6 |
| slot6 | 28.1 | 25.9 | 22.1 |
| seed (`V:\ffw\seed\Library`) | 10.1 | 10.1 | 0.2 |
| players (12 slots) | 22.4 | 6.9 | 17.2 |
| tmp (8 worker folders) | 30.7 | 21.6 | 18.1 |
| **All** | **199** | **174.3 on disk (union)** | **133.7** |

Inside one sandbox (slot2 and slot3, logical GB; every row is exclusive to its sandbox unless noted; all measured):

| Part | slot2 | slot3 | Needed for | Regenerable |
|---|---|---|---|---|
| Tracked tree: Assets | 5.8 | 5.8 | everything | from git |
| Tracked tree: specs/ (2.4 GB of it mp4, 2.5 GB under `*/proofs/`) | 3.1 | 3.1 | nothing at run time | from git |
| Tracked tree: FMODProject/ | 1.0 | 1.0 | `Build/Desktop` banks (0.06) and `Narration` (a test reads it) | from git |
| Library/Artifacts | 6.6 | 5.9 | the editor | by reimport (slow) |
| Library/EntitySceneBundles | 3.2 | 3.5 | player builds | by a build |
| Library/PlayerDataCache | 2.9 | 1.4 (shared with other slots) | player builds | by a build |
| Library/BurstCache | 2.8 | 0 | player builds | by a build |
| Library/PackageCache | 2.0 | 2.0 | the editor | from the package cache |
| Library/Bee | 1.7 | 1.2 | incremental script compiles | by a full compile |
| Library/ShaderCache, BuildCache, Search, the rest | 1.6 | 0.9 | the editor and builds | yes |
| Builds/ | 1.8 | 0 | the worker's last builds | by a build |
| Temp/, obj/, Logs/ | ~0 | ~0 (slot5's Temp: 1.3) | the running editor | yes |

What the tables say:

1. **The tracked tree is about 10 GB, and every sandbox holds its own copy.** `git worktree` and Git LFS write full
   copies. 8.5 GB of the 10 is LFS (measured: `git lfs ls-files`, 5,023 files). The five copies share nothing on disk
   (measured).
2. **The Libraries were meant to be block clones of the seed, and they are not.** slot3 holds 9,684 of the seed's
   10,076 artifact files, with the same names, sizes and modification times, and 41,725 of its 42,325 PackageCache files.
   Yet slot3 shares 0.06 GB with the seed on disk, and the five sandboxes share almost nothing with each other.
   - FF Factory's design says the Library is cloned from the seed at provision and at the Dev Drive move
     (`machine/sandboxes.ts:433-448`, `server/proc.ts:188-206`, `docs/worker-install.md` steps 3-4 of the move). The
     copy engine clones today (measured, above).
   - So the copies made when these sandboxes were created on 2026-10-11 (Library folders created 23:21 to 23:35, the
     seed at 22:47) were either full copies, or were later rewritten in place with the same contents. I could not tell
     which without the daemon's own log, which workers cannot read.
3. **Sandboxes grow past the seed.** A sandbox Library holds 24,000 to 25,000 artifact files against the seed's 10,076.
   Its build caches (EntitySceneBundles, PlayerDataCache, BurstCache, Bee, Builds) add 4 to 12 GB once the worker
   builds a player. Whether Artifacts keeps stale entries, and how to reclaim them, is w1575's question.
4. **Player slots** copy the same build into 12 folders. They share part of it (6.9 GB exclusive of 22.4), and 17.2 GB is
   still duplicate. `players\slot4-0` and `slot4-1` (1.85 GB each) are named after slot4, which w1575 deleted; I did not check who holds them.

## Options

Each option is per sandbox unless it says "drive".

| # | Option | Saves | Cost | Risk | Where |
|---|---|---|---|---|---|
| A1 | **Turn on ReFS deduplication on V:** (`Enable-ReFSDedup -Volume V: -Type Dedup`, then a nightly `Set-ReFSDedupSchedule` with a duration cap) | Drive: up to the 133.7 GB of whole-file duplicates and more at block level (lower bound, measured). Per sandbox: 21 to 23 GB, leaving each at its own 4 to 10 GB. | One admin step. A first job reads the whole drive once (an hour or more, estimate), then incremental runs. Savings decay as files are rewritten until the next run. | Microsoft documents it for Windows Server 2025 and Azure Local (sourced). On Windows 11 the cmdlets and `ReFsDedupSvc` exist on LothDesktop (measured, build 26300), but client support is undocumented (guess: works). It cannot run alongside Windows Data Deduplication. Disabling it leaves data deduped (sourced). Try it on a scratch ReFS VHDX first. | Machine setting; FF Factory's SYSTEM helper (`ffsb-helper`) could own the schedule |
| A2 | **FF Factory re-clone pass** (no admin): for each file in a released sandbox that matches the seed or another sandbox by size and hash, share its extents (`FSCTL_DUPLICATE_EXTENTS_TO_FILE`), in place | The whole-file share of A1: about 21 GB per sandbox (measured duplicates) | Code in the daemon. One read of the sandboxes per pass (minutes). | Low if it runs only on released sandboxes and files not open. Any write unshares a file again, which is safe. | FF Factory daemon |
| A3 | **Fix provisioning so a new sandbox shares from the start.** Check the clone share after `copyTree` and say so when it is near 0. Clone LFS files from the clone's `.git/lfs/objects` after checkout. | Library: about 7 GB (Artifacts 5.2, PackageCache 1.9, measured). Tracked tree: up to 8.5 GB (LFS, measured). | Seconds per provision. | Low | FF Factory (`machine/sandboxes.ts`) |
| B | **Leave proof media out of sandboxes**: a sparse checkout without `specs/**/*.{mp4,png,jpg,gif,webm}`, and new proofs go to `publish_review` instead of the repo | 3.1 GB (measured) | An agent that wants an old proof fetches it on demand. | Low. Needs per-worktree sparse checkout (`extensions.worktreeConfig`); merges and `ff-pr` are unaffected. | FF Factory provisioning; the "no proof media in git" rule goes in the game repo |
| C | **Leave FMOD source audio out of sandboxes**: sparse `!FMODProject/**/Assets/Soundtrack/`, `!…/Production/` | 0.9 GB (measured) | None at run time. Unity reads banks from `FMODProject/finalfactory-fmod/Build` (`Assets/Plugins/FMOD/Resources/FMODStudioSettings.asset:217-220`). | Low to medium. The FMOD integration's source-project features (event browser) may warn. Keep `Narration`: `Assets/Tests/Objectives/NarrationClipsTest.cs:113` hashes a file there. | FF Factory provisioning |
| D | **Trim player-build caches on release** (EntitySceneBundles, PlayerDataCache, Builds older than the newest; today only BuildCache and BurstCache are trimmed, `server/cleanup.ts:202`, `server/cacheTrim.ts`) | 4 to 8 GB in a sandbox that built a player (measured) | The next player build in that sandbox is a full one (minutes, estimate). | Low: all regenerable | FF Factory clean-up |
| E | **Drop the Library of a sandbox idle for days**, re-clone it from the seed when the sandbox is next used | 17 to 21 GB per idle sandbox today, only its own changes after A | Import of what changed since the seed (minutes, estimate), unless A3 makes the re-clone near free | Low; it is the existing remove-and-provision path | FF Factory pool |
| F | **Refresh the seed from master** (weekly, or after a release), so new sandboxes start close to master | Shrinks what a new sandbox imports and owns; little on its own with A | One import in a spare sandbox | Low | FF Factory pool |
| G | **Unity Accelerator (cache server)** | 0 GB of disk (estimate): the Accelerator stores import results and serves them to editors (sourced: Unity's Accelerator manual), and each editor keeps what it downloads in its own `Library/Artifacts`. It saves import time, which makes E cheaper. | A service to run. | Low | Machine; game repo settings |
| H | **Fewer sandboxes** | About 25 GB per sandbox today, about 4 to 10 GB after A | Less parallel work | None | FF Factory pool size |
| I | **Delete unused assets from the repo** | Up to 3.6 GB of Assets that no scene, prefab, Resources folder or code name reaches (measured GUID scan, transitive), of which: Audio/Music 0.87 (wavs that duplicate the FMOD source), GabrielAguiarProductions 1.2, Art 0.8 (two PSDs of 115 and 99 MB), ExternalAssets 0.46; raw art (`.psd` 0.57, `.blend` 0.22, `.blend1` backups 0.20, `.rar` 0.05) | A build and a playtest per batch | Medium. A GUID scan misses loads by computed path, Addressables labels, shaders by name and editor tools. Changes the game repo. | Game repo, lothsahn's decision |
| J | **Player slots share their build** (copy into a slot with a block-clone copy) | Drive: up to 17 GB (measured duplicates) | None | Low | Game repo `scripts/nightly/player_slots.py` |

Sparse checkout of other folders gains little: everything else tracked is under 0.1 GB. Partial clone (`--filter`)
saves little here (estimate): the worktrees already share one clone's objects, and the big files are LFS.

## Recommendation

In this order, by GB saved per unit of risk:

1. **A1 on LothDesktop as a trial** (lothsahn's decision: an admin step on a machine).
   - First, a ten-minute test on a small scratch ReFS VHDX shows whether Windows 11 runs it.
   - Then V:, with a nightly schedule capped at 2 hours.
   - Measure `Get-ReFSDedupStatus` and V: free space before and after.
   - Expected: 80 to 130 GB back on the drive (estimate from the 133.7 GB measured duplicates, less what is rewritten
     between runs).
   - If Windows 11 refuses it, do A2 instead: the same files shared by FF Factory's own code, with no admin.
2. **A3**, so a new sandbox starts shared and the daemon says when a copy did not clone. This is the fault the study
   found: the seed design is right, but today's Libraries do not share it.
3. **B and C** in FF Factory's provisioning: 4 GB a sandbox at almost no cost. Add a game-repo rule that proof media go
   through `publish_review`, not into `specs/`.
4. **D**, then **E**, in FF Factory's clean-up, once A has made a re-clone cheap.
5. **I** only as a separate, reviewed game-repo change. It is worth 1 to 3.6 GB a sandbox and carries the most risk.

G is not a disk saving. H is the fallback if A fails. J is small and can go with the next `player_slots.py` change.

The unused-asset candidate lists (GUID scan, raw art, duplicates, specs by folder) were written to the w1576 worker's
temp folder and published as FF Factory attachment `att_p0hdy2lymi80` (`w1576-sandbox-disk-data.zip`), not kept in this repo.

## Results (phase 2, 2026-10-19)

lothsahn: "Do 2-4.  For 1, let's not do 1b.  Let me run the admin prompts if necessary to make it work", then "Drop
option 3; have the ops worker run the dedup script on lothdesktop over ssh". Their option numbers: 1 = A1, 2 = A3,
3 = B and C, 4 = D and E.

**TL;DR:** ReFS deduplication runs on LothDesktop's V: and gave the drive back 132 GB (65.0 to 197.2 GB free). What a
sandbox holds alone fell from 21.6–30.8 GB to 4.6–8.2 GB (measured). A3, D and E shipped in FF Factory. B and C were
dropped.

### A1: ReFS deduplication on V: (on, LothDesktop)

The admin script is `refs-dedup-trial.ps1`, run elevated by the ops worker at 19:13 local. It ran a scratch test first:
a 32 GB ReFS Dev Drive VHDX holding two byte copies of the seed's `Library\Artifacts` (5.19 GB each). The test passed:

- the job processed 10.34 GB and gave back 5.43 GB of free space;
- 0 of 200 sampled files hashed differently afterwards;
- a write to one copy left its twin unchanged.

So Windows 11 (build 26300) runs it: the cmdlets work on a client edition, which Microsoft does not document. Then the
script turned dedup on for V:, with these settings:

- `Enable-ReFSDedup -Volume V: -Type Dedup`.
- `Set-ReFSDedupSchedule`: every day at 03:00, 2 h cap, 50 % CPU, skipping files changed in the last hour.
- A first job right away, with the same caps.
- A SYSTEM task, `ffsb-helper-dedupstatus`, that the worker user may start. It writes `Get-ReFSDedupStatus` to
  `C:\ProgramData\ffsb-helpers\results\dedup-status.json`.

**Checking dedup without admin (w4872).** `Get-ReFSDedupStatus` and `Get-ReFSDedupSchedule` answer "Access is denied"
to a worker, but the event log is readable:
`Get-WinEvent -LogName 'Microsoft-Windows-ReFsDedupSvc/Operational' -MaxEvents 20`. Event 3 is a job's start, and
its JSON gives `SizeOnDisk`, `TotalDedupSavings` and the run's parameters (`FullDedup`). Event 4 is its stop, and its
JSON gives `RunStatus`, `StatusCode`, `Duration`, `ScannedOnLastRun` and `DedupedOnLastRun`. On LothDesktop the daily
job starts at 08:00Z, which is 03:00 local, even though the task's trigger and `NextTime` read 07:00Z (measured, events
from 2026-11-12 to 11-19). Total savings fell from 238 GB to 203 GB between 11-17 and 11-19 while every run
succeeded. That is the decay described below, not a fault.

**A remount of V: can stop the dedup service watching it (w6573).** Both remounts since dedup was turned on (the
helper's `mount`, `compact` or `grow`, or anything else that detaches the VHDX) left `ReFsDedupSvc` (a demand-start service)
not deduplicating V: until the service restarted (measured):
after a remount on 2026-11-08 20:33Z no event 6 came until the 11-09 08:00Z job itself started the service (job
started 08:00:02, service 08:00:26, event 6 08:00:39), that job never logged an end, and nothing ran until the 11-11
reboot; a remount on 11-26 05:00Z was followed by no event 6, the 11-26 08:00Z job failed with 0x80070015
(ERROR_NOT_READY) and no job ran after it, with the volume's scheduled task stuck in Running. An administrator's
`Restart-Service refsdedupsvc` (and stopping the stuck task) brought event 6 back at 2026-11-27 23:00Z. Event 6, "started monitoring" a volume, has only ever been logged at a service start (measured, 10-19 to 11-27). The
helper's `mount`, `compact` and `grow` now wait up to a minute for an event 6 newer than V:'s last dismount (ReFS event 303 naming
V:'s volume id; shutdown and boot log none, so a mount at boot does not warn) and, when none comes, say so in their result (warn only; they restart nothing; read from the event log, not the dedup cmdlets). To check by hand without admin:
`Get-WinEvent -FilterHashtable @{LogName='Microsoft-Windows-ReFsDedupSvc/Operational'; Id=6} -MaxEvents 3`, and compare
its time with V:'s last dismount (events 300 and 303 in `Microsoft-Windows-ReFS/Operational` naming V:'s volume
id, f1ab3378 on LothDesktop). A remount logs no event 7 ("stopped monitoring") there; only the service's own stop
did (2026-11-27 22:59Z, measured).

**The repair runs by itself (w6597).** `ffsb-helper-deduprepair` runs `refs-dedup-repair.ps1` every night at 01:30, before
the 02:00 (local) dedup job, and the helper's `mount`, `compact` and `grow` start it at once when their watch finds no
event 6. It reads the two event logs and the volume task's state, and calls the drive broken when V:'s last dismount is
newer than its last event 6, when the last job failed with 0x80070015 since the last event 6, or when the volume's task
has been Running for more than 3 hours since the last job started. To repair, it stops `refsdedupsvc`, tries `schtasks /end` on the volume's
task if that is still Running, starts the service, and waits up to 2 minutes for a new event 6. Its result is
`C:\ProgramData\ffsb-helpers\results\dedup-repair\dedup-repair.json` (one line per run in `dedup-repair.log` beside it),
and each result records the account, groups and privileges that run had (`whoami`).
It runs with only the rights the repair needs: as LOCAL SERVICE with the task's own SID (`ProcessTokenSidType
Unrestricted`) and no privilege but `SeChangeNotifyPrivilege`. The installer grants that SID one ACE on `refsdedupsvc`
(`LCRPWP`: query status, start, stop) and write on its own results folder, and nothing else. It saves the service's
security descriptor as it was first found in `refsdedupsvc.sddl.orig`. That copy is never restored from: a Windows update can
change the descriptor later, so restoring the copy by hand would undo that update's change; to take the grant away, use `-Uninstall`.
Installed and updated like the other helper tasks
(`devdrive.ps1 ensure`, `install-privileged-helpers.ps1 -Actions deduprepair`). The app's user may start it but not change it.
`-DedupRepairMode check` installs it to find and log only. `-Uninstall` removes the task and the ACE, and reads the descriptor
back to confirm the ACE is gone. Neither is a lasting off switch: the next `devdrive.ps1 ensure` or elevated worker update
registers the task again in repair mode.
A read the repair cannot make fails loudly (`ok=false`): an event log it may not read, or a volume task whose state
the Task Scheduler refuses it (`unreadable`), is never taken as "nothing to repair" or "repaired". Nor is a volume task that is there but has no next run time
(Disabled, or no trigger): it is reported (`ok=false`) without a restart, which would not change the task (w6799). It reads the task and
the service through their APIs (the Task Scheduler's `Schedule.Service`, the service controller), not the text of
`schtasks` or `sc query`, whose words are translated on a non-English Windows; "missing" is the Task Scheduler's own
not-found code, 0x80070002 or 0x80070003 (w6796).
Once it has stopped the service it always starts it again (a second try if the first start is refused), whatever fails
after the stop. Stopping the service deletes the volume task, and that task is the nightly job's trigger, so "repaired"
needs it back with a next run time (a Disabled task has none): the run waits up to 120 s for the service to register it
again and fails (`ok=false`) if it does not. The script never makes the task itself. A missing volume task is also a reason
to repair on its own, but only once: when a repair's restart did not bring it back (dedup turned off on V:, say), the next
runs report it (`ok=false`, "not restarting the service again", so the watch warns each day) without restarting the service,
until V: is next dismounted and mounted (w6796). (Measured on LothDesktop,
2026-11-28: after the ops worker's stop and start the task was back, registered anew (never run, next run 02:00); on
windows-latest, which watches no volume, it stays missing.) (The
first forced test on LothDesktop, 2026-11-28, left the service stopped: `schtasks /query` of the deleted task wrote to
stderr, which Windows PowerShell 5.1 treats as a terminating error under `Stop`. Native commands now run through a helper
that keeps their stderr as text.)

**The forced test.** Starting the volume task by hand does not trigger a repair: it logs a fresh job start, and a task is
stuck only after 3 hours Running. The test mode does: `install-privileged-helpers.ps1 -Actions deduprepair -DedupRepairMode
force` registers the task to repair whatever the state. Then, elevated:
0. Check no dedup job is running on V: (the volume task is not Running and the newest ReFsDedupSvc event is not a
   start, 3).
1. `schtasks /run /tn "\Microsoft\Windows\ReFsDedupSvc\{<volume GUID>}"` and check it shows Running. A real dedup job
   starts and the repair's service stop cuts it short; the next nightly job runs as usual.
   This makes the test cover a Running task.
2. `schtasks /run /tn ffsb-helper-deduprepair`, wait until it is not Running, and read `dedup-repair.json`. Want `did` to
   list the stop, the task gone or ended, the start and `service RUNNING`; `state` "repaired" with a new event 6 and
   "volume task back"; and then check it yourself: `schtasks /query /tn "\Microsoft\Windows\ReFsDedupSvc\{<volume GUID>}"
   /fo list` answers, not Running, with a Next Run Time (the nightly trigger). (Those field names are English Windows';
   the script itself reads the Task Scheduler's API.)
3. `install-privileged-helpers.ps1 -Actions deduprepair` again, which puts it back in repair mode. Never leave it in force
   mode: it would restart the service every night.
If it goes wrong: elevated, `sc.exe start refsdedupsvc`, then wait for event 6 for V: and check the volume task answers
with a Next Run Time as in step 2. If the task is still missing, stop there and ask: making it again is a dedup setting.
The Dev Drive e2e runs force mode as the task (LOCAL SERVICE) on windows-latest, and runs the script elevated with
`-FailAfterStop` to prove the service is started again after a fault.

The full log is `C:\ProgramData\ffsb-helpers\results\refs-dedup-trial.log`. To undo:
`Clear-ReFSDedupSchedule -Volume V:` then `Disable-ReFSDedup -Volume V:`. Data already shared stays shared (sourced).
Then remove the repair task too: `install-privileged-helpers.ps1 -Uninstall -Actions deduprepair`. Otherwise its 01:30 run
finds no volume task, restarts refsdedupsvc once, and then reports "not restarting" every night. The next
`devdrive.ps1 ensure` or elevated worker update registers it again; the back-off above keeps that to a warning.

**The daily job is incremental, so a weekly full pass runs too (w4502).** `Start-ReFSDedupJob` without `-FullRun` processes
"only new or changed files" (Microsoft's docs). On 2026-11-16 the nightly job reported success (29 min, result 0) while 54 GB
of byte-identical files written before its last run were still unshared across the sandboxes (Library ContentArchives,
BurstCache, PackageCache; measured with a cluster-map duplicate scan). The privileged helper's `dedup` action runs one full
pass (5 h cap, 50 % CPU, files changed in the last hour skipped); `install-privileged-helpers.ps1 -Actions dedup` registers it
as `ffsb-helper-dedup`, every Sunday at 04:00 with a 6 h task limit, and the worker user may start it
(`schtasks /run /tn ffsb-helper-dedup`). Its result is `results\dedup.json`. `Start-ReFSDedupJob` returns as soon as the job
starts and the job runs on in the background, so the helper polls `Get-ReFSDedupStatus` every 30 s until it stops (at most
630 polls, the 5 h cap plus 15 min) and only then writes free space before and after, the job's duration, its savings and
`LastRunStatus` (w4509; before that the first pass on LothDesktop, 2026-11-17, wrote "0 min, 49.4 -> 49.4 GB" while it ran
43 min and saved 161 GB, which `dedup-status.json` showed).

**Every Dev Drive install and update registers it (w4517).** `scripts/worker/devdrive.ps1` `Register-Tasks` installs
`ffsb-helper-dedup` with the other helper tasks (mount, trim, compact, grow), so the installer and an elevated update
(`devdrive.ps1 ensure`) register it and copy the current helper. An update that is not elevated, on a drive made before the
task existed, asks for the one administrator prompt on the PC's desktop (or says it waits, over ssh without one:
`ensureHelperTask` in `scripts/worker/worker.ts`), as it does for the grow task. On a volume where ReFS dedup was never turned
on (`Enable-ReFSDedup`), or a Windows without the ReFS dedup cmdlets, the task runs nothing and its result says so.

The first job, measured:

| | Before (19:28 local) | After (21:30 local) |
|---|---|---|
| V: free | 65.01 GB | 197.16 GB |
| `savingsOnLastRun` | 0 | 181.5 GB, of 274.7 GB processed |
| Physical union of the sandboxes, seed, player slots and `tmp` (`Phys.cs`) | 174.34 GB | 79.65 GB |

At 21:30 the job still said `running` at 98.7 % progress, a figure it had shown since 20:46, past its 2 h cap. V: free
space did not change in that time.

Per sandbox (`Phys.cs`, FSCTL_GET_RETRIEVAL_POINTERS). "Exclusive" counts the clusters only that sandbox uses. "Fair
share" splits each shared cluster across its users.

| Sandbox | Exclusive before | Exclusive after | Fair share before | Fair share after | Logical after |
|---|---|---|---|---|---|
| slot1 | 21.60 | 8.20 | 22.29 | 12.52 | 31.01 |
| slot2 | 30.81 | 4.63 | 31.69 | 9.39 | 32.84 |
| slot3 | 22.72 | 6.67 | 23.45 | 11.77 | 31.53 |
| slot5 | 22.92 | 4.92 | 23.85 | 9.42 | 31.02 |
| slot6 | 25.89 | 8.11 | 26.60 | 12.70 | 32.67 |

All in GB. The logical sizes grew by 0 to 7.6 GB between the two measurements (workers built and imported meanwhile). The
after figures hold more data, not less.

Savings decay as workers rewrite files. The nightly run takes back what changed. What reading a deduplicated file costs
the editor or a build is not measured.

### A3: sandboxes share their LFS files from the start (FF Factory PR #464, merged)

After provisioning, and on each release trim of a sandbox whose project is not open, `machine/sandboxes.ts` runs `git
lfs dedup`. That re-creates each LFS file in the worktree as a block clone of the clone's `.git/lfs/objects`. In slot2 it
shared 5,026 files, 9.10 GB (git-lfs's own count), in 9 s, and `git status` stayed clean. It skips a dirty worktree
and says so in the log.

The study also found Libraries that did not share the seed. Every copy mode FF Factory uses clones today: robocopy
with `/MT:8`, robocopy single-threaded and `Copy-Item` all left 0.01 GB of 0.68 GB exclusive (measured). Why the
Libraries made on 10-11 did not share stays unexplained. A1 now covers them anyway.

### B and C: dropped

All 3.1 GB of specs media and all 0.91 GB of FMOD Soundtrack/Production audio are LFS files (measured), so A3 already
shares them. A sparse checkout would free about nothing more. It would also change the main clone's repository format
(`extensions.worktreeConfig`) and make `git add` refuse proof files. lothsahn dropped it, and with it the proposed
proofs-through-`publish_review` rule.

### Slot repos borrow the clone's objects (w5614)

A slot-repo sandbox ([Slot repos](machines.md#slot-repos-w5614)) has its own `.git` whose `objects/info/alternates`
names the main clone's objects, so its git folder starts near empty (0 objects) and its LFS files come from the
clone's LFS store as with A3 (measured, w5614 step 1). Objects its own fetches and commits make stay in its `.git`
until it is deleted. The clone's `gc.pruneExpire=never` keeps unreachable objects in a cruft pack instead of pruning
them, so the clone's `.git` does not shrink by pruning while slot repos exist.

### D and E: release trim and re-seeding (FF Factory PR #465)

- **D:** the release trim dropped `Library/EntitySceneBundles` and each `Library/PlayerDataCache/<target>` whole once nothing
  in it was written for 24 h (1.48 GB on LothDesktop). Withdrawn by w2752 (lothsahn, 2026-11-01: "A cold unity station is quite
  slow so we should make sure to not do it often"): the next player build of that sandbox was then a cold one. The trim now takes
  only stale entries of `BuildCache` and `BurstCache` (`docs/self-recovery.md`, "Sandbox Library caches").
- **E:** a sandbox nobody used for 3 days (`RESEED_IDLE_DAYS`) gets its Library cloned from the seed again. It acts
  only where the copy is a block clone (`librarySeedCopy: 'clone'`, or a Mac). No sandbox on LothDesktop qualified
  today.

Not done: 1b, by lothsahn's decision (FF Factory sharing identical files with its own code, A2). Option 5 was not
part of this phase.

## Scene archives (w10378, 2026-12-23)

**The old files in `Library/EntitySceneBundles/ContentArchives` can go one by one; the newest build's own record says which.**
Every player build whose scenes changed writes one more archive there (120-165 MB, named by its content hash), and nothing
removed the old ones: 19.1 GB in biscuit's slot1 and 6.4 GB in its slot2 (w10360), 4.6 GB in m5's slot3.

**Which are needed (Entities 1.4.7, Scriptable Build Pipeline 2.6.1, from their source).** The folder is an output folder. A build
copies an archive there out of `Library/BuildCache` when it is missing or its time differs, and packs it again when the cache
lacks it. It rewrites `archive_dependencies.txt` with the archives its player loads and copies only those into the player. An
archive's age is no sign: its time is when that content was first cached, so the one in use can be the oldest.

**Measured** on m5's slot3, master `87a09b0e`, Mac player through `scripts/nightly/build_player.sh`, no editor open:

| Build | Archives before it | Result |
|---|---|---|
| first | 34 old ones; it adds 1 | 535 files |
| trim | 34 unnamed archives (4,560 MB) moved aside, 1 left | 535 files; same 6 differ from the first as in the control; starts and loads `TimTesting-0.50.0.92` |
| whole | the whole folder moved aside | 535 files, same 6; the one archive was back, the old ones were not |
| control | the 34 put back | 535 files, same 6 differ from the first |

The six change in any repeat build: `boot.config` holds a new `build-guid`, and the main binary, `globalgamemanagers`,
`resources.assets`, the scene's `.entities` file and the code signature differ too. The scene archive itself is identical in all
four. m5 takes no timed work, so these builds say nothing about time.

**Time** (w10396, measured 2026-12-23 on lothdesktop, Windows player of the same commit, repeat builds one after the other under
one exclusive bench ticket): removing the old archives did not make a repeat build slower.

| Build | Archives before it | Total | Average load |
|---|---|---|---|
| base1 | 13 (1,611 MB) | 166.5 s | 46% |
| trim | 1: 12 unnamed ones (1,486 MB) moved out | 129.1 s | 31% |
| base2 | 1 | 126.2 s | 26% |
| whole | 0: the whole folder moved out | 123.5 s | 23% |
| base3 | 1 | 122.7 s | 21% |

base1 ran first, under the highest load, and is the only leg with the old archives there, so its longer time is no proof that
they slow a build. All five players have the same 524 files; the three that differ between base1 and trim (`boot.config`,
`globalgamemanagers`, `resources.assets`) also differ between base2 and base3, where nothing changed. In "whole" the archive most
likely came back out of `BuildCache`, which holds an identical copy (inferred). Not timed: a build of another commit that needs
a removed archive again; only 3 of the 13 had a same-size file in `BuildCache`, and any other would be packed again.
Not measured: a build after both the archives and `BuildCache` were gone (the source says it packs them again, as a cold build does).

**The rule** is `sandbox-lib-scene-archives` (`docs/self-recovery.md`, "Backstop"): listed only at first (w10378), removing by default since w10337. Clearing the folder whole gains one
archive more than the rule and stays withdrawn (w2752, above).
