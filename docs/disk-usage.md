# A machine's disk breakdown (w8091)

lothsahn asked for this (w8091): "Update the daemon to be able to provide a per folder breakdown of folder size and file
count similar to du or df or something so you can read this in the future. This should help scheduling cleanup work in the
future. The intent is to make it easier for you to understand what's happening in low disk situations."

Every machine's daemon keeps a du-style breakdown of its install folder. Orchestrators, the dispatcher and the ops worker read
it with the portal's `disk_usage` tool. Workers on the machine can read the kept file directly.

## What it shows

`disk_usage machine=<id>` answers the last kept scan at once, with its age:

- **One header line**: when the scan ended, why it ran (`start`, `schedule`, `low-space` or `asked`), how long it took, whether it is complete, and how
  the walker ran.
- **The size kind**: on macOS and Linux, allocated blocks as du counts them, with hard links counted once. On Windows, the files'
  lengths from the directory listing. Hard links and block clones are counted per copy there, so a cache of clones can read
  larger than the disk it takes. Free space is always the volume's own number.
- **Shared clones** (w11626): du counts a copy-on-write clone in full for every copy. Each slot cache on macOS
  (`cache/slots/<name>`) is a set of APFS clones of `cache/<tool>`, so its line, and every line above it, reads
  `3.23 GB (3.23 GB of it shared clones: takes at most 0 GB)`. Deleting such a folder frees only the last figure. Measured on m5 on
  2026-12-27: 17 slot caches read 58.7 GB and held 0.31 GB of their own.
  - "At most", because other folders' clones (a sandbox's `Library`) are not measured and still count in full.
  - A line without it was not measured. Windows has no cheap count of shared blocks per file, and on Linux a slot cache
    links to the seed or is a full copy (docs/worker-root.md), so its size there is real, except on a disk with reflinks.
- **Volumes (df)**: free and total space of each volume a root lies on.
- **Each root as a tree**: largest folders first, three levels deep under the install folder (`cache/slots/<name>`,
  `sandboxes/<id>/<part>`). Each line gives its size in GB, files, folders and newest last-modified time (UTC).
  - A folder's smaller children are rolled into one `+N more` line.
  - Children are listed only under folders that hold at least 2% of their root.
  - The text stops at about 70 folder lines.
- **`focus`**: one subtree in full, two levels, 50 children each. It takes a path inside the install folder (`cache/slots`) or
  an absolute one.
- **`refresh`**: starts a new scan in the background and still answers the last one. Ask again a few minutes later. A refresh
  within 10 minutes of the last scan's end is refused with a note, and two asks never start two scans.

What a line's numbers lack is said on it:

- `counts from 2 d ago`: the folder was not reached in this scan, so it shows the counts of the scan that last walked it.
- `NOT WALKED YET`: no scan has reached it yet; it reads 0. Each root's header line counts its folders walked in this scan,
  kept from earlier ones (with the oldest's age), and not walked yet.
- `INCOMPLETE`: a walk cut off by the time budget; its numbers are a floor.

Secret folders are never named: a root's `N secret folders left out` line counts them, and nothing in them is listed
or counted (lothsahn: "leave secret folders out of the output"; the kept file holds the count only).

## What it walks

These are the roots (`diskRoots` in `machine/diskUsage.ts`):

- the install folder (`root` in daemon.json; `V:\ffw` on LothDesktop);
- the sandbox root and the daemon's app folder, two levels deep, where they lie outside the install folder.

A root inside another is walked once. A root on Windows' system drive is never walked (lothsahn: nothing on C:).

Never entered:

- **Links**: symlinks, junctions and mount points are counted on their folder's line as links not followed.
- **Other volumes** mounted inside a root (du -x).
- **Secret folders**, by name, in any case, at any depth: `secrets`, `gh-app`, `hosts`, `vault`, `.ssh`, `.gnupg`
  (`DISK_USAGE_SKIP`).

The walk is read only: it lists folders and reads entries' metadata, and the daemon writes only its own result file.

### A scan in two passes

One depth-first walk cut off by its budget is useless on a busy disk: on LothDesktop it spent a 3-minute budget inside one
folder of `tools-medium` and every other folder read 0 (measured, below). So a scan is incremental:

1. **Shape**: each root is listed to its depth (3 for the install folder) without entering the deepest folders, the
   *units* (`cache/slots/<name>`, `sandboxes/<id>/<part>`). This pass gets at most half the budget.
2. **Units**: one walker reads the units' paths on stdin and walks each whole, one JSON line each: the units never walked
   first, then the one last tried longest ago, taking turns across the top folders, until the budget runs out. "Last
   tried" is the later of its last whole count (`at`) and its last walk of any kind (`t`), so a huge folder the budget
   cuts short goes to the back and cannot take every scan's budget (review w8127).
3. **Merge**: results are matched to their units by the path each echoes. A unit walked now gets its counts and the time
   (`at`). A walk cut short is a floor: an earlier whole count, or a larger earlier floor, is kept over it. A unit not
   reached keeps its counts and `at` from the last kept report. A root is complete only when its shape pass finished and all its units were walked in this scan.

4. **Shared clones** (macOS, `machine/slotClones.ts`): one reader (nice 19, asleep half the time, at most 20 minutes) reads
   each file's clone id and private size in the slot caches and the seeds. A clone family counts once across them. If it
   fails, the daemon's log says so and the sizes stay as du has them.

So each scan refreshes the stalest folders first, and a few scans fill in the whole tree even on a disk too busy to walk
it in one.

## When it runs

`tick()` runs every 5 minutes, starting 10 minutes after the daemon starts, off the start's rush. It starts a scan:

- when none is kept (`start`);
- when the last is 24 hours old (`schedule`);
- while space is short, when the last is 3 hours old (`low-space`). Space is short when the last clean-up pass ended below its
  soft threshold, or the pool's disk state is warn or worse;
- when a root's shape pass failed in the last scan: an hour after it (`retry 1`), and after each retry that fails again
  twice as long (2 h, 4 h, 8 h, 16 h), then once a day (`retry N`; w8179, review w8206). While such a root is kept this
  alone decides, and the count is in the kept report's `why`, so a restart keeps it; a `disk_usage` refresh starts it again.

A root whose shape pass fails (the walker did not start, crashed or said nothing; not a shutdown, not the time budget) keeps
the last report's folders, each with the age of its numbers, its units are not walked in that scan, and its error starts
`the shape pass failed: `. With no earlier report it is an empty line with that error.

`refresh` on the tool starts one on demand (`asked`). Only one scan runs at a time. The result is kept in
`<daemon app folder>/disk-usage.json` (`DiskUsageReport` in `shared/diskUsage.ts`), written in place. It is on the
daemon-folder read list (`server/daemonReads.ts`), so a worker on the machine may read it with a plain read command. A
restarted daemon reads it back and does not scan again before it is due. At shutdown the daemon calls `DiskUsage.stop`: the
walker running is killed, no walker starts after it (the scan ends at its next step), the scan's result is not written, so
the kept file stays the last whole report, and no scan starts again (review w8131).

## How it stays light

A huge tree (about 7M entries in LothDesktop's `V:\ffw\cache`) must not take the machine from its work.

- **Windows**: `machine/winDiskUsage.cs`, built once with the .NET Framework's csc into `<app>/bin/ffdiskusage.exe`
  (`machine/csHelper.ts`).
  - It lists each folder with `FindFirstFileExW` (`FindExInfoBasic`, `FIND_FIRST_EX_LARGE_FETCH`). Each folder's names, sizes and
    times come back in a few large calls, with no open or stat per file.
  - It runs at the idle CPU class in background mode (`PROCESS_MODE_BACKGROUND_BEGIN`: very low I/O and memory priority).
  - If the helper cannot be built, the node walker runs at the idle class instead.
- **Linux**: `machine/diskUsageWalk.ts` under node, at nice 19 and `ionice -c3` (idle).
- **macOS**: `machine/diskUsageWalk.ts` under node, run by `taskpolicy -b` (the background band: throttled CPU and I/O) at nice 19.
- **Everywhere**:
  - **Duty cycle**: 100 ms of work, then 100 ms of rest.
  - **Time budget**: 60 minutes for the whole scan across its roots, the shape passes taking at most half. Units not reached
    keep their earlier counts (above). A walker that outlives its budget by 2 minutes is killed.

The walkers read entries with the read-only calls named above and write only their JSON to stdout.

### Measured on LothDesktop (2026-12-04)

V: was saturated by other work during these runs: all 16 cores busy, disk queue 4 to 200, about 2,000 transfers a second.

**Windows I/O mode A/B.** The C# walker ran over `V:\ffw\cache\slots` in alternating legs of 30 to 45 s, each mode with the
duty cycle:

| I/O mode | Entries per leg |
|---|---|
| background mode | 29k to 72k |
| one step lower I/O priority (`ProcessIoPriority` 1) | 5k to 10k |
| normal I/O at below-normal CPU | 20k |

Background mode was both the gentlest and the fastest, so it is the default (`--io verylow`; `low` and `normal` remain for
measurements).

**Full cache.** A 20-minute background-mode walk of the whole `V:\ffw\cache` under that load walked only 20k entries, so a
scan in a busy hour can end incomplete. The next scheduled or low-space scan tries again.

**Walker check.** On a quiet tree (this repository, 3,362 entries) the C# and node walkers gave the same counts in 0.4 s.

## Code

| Part | File |
|---|---|
| Shape, roll-up and text | `shared/diskUsage.ts` (`rollUp`, `renderDiskUsage`, `describeDiskUsage`) |
| Roots, commands, schedule and kept file | `machine/diskUsage.ts` (`DiskUsage`, `diskRoots`, `walkCommand`, `runWalk`) |
| Walkers | `machine/diskUsageWalk.ts`, `machine/winDiskUsage.cs` |
| Daemon wiring | `machine/daemon.ts`: the `disk_usage_now` message, the timer, `diskUsage.stop()` at shutdown |
| Portal call | `server/machines.ts` `diskUsageNow` (`disk_usage_now` / `disk_usage_result` in `server/machineProtocol.ts`) |
| Tool | `server/agents.ts` `disk_usage` (machines group; dispatcher, personal and remote orchestrators, ops) |
| Tests | `machine/diskUsage.test.ts` |

A daemon from before w8091 does not answer: the tool says so after 30 s.
