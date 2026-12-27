- **The clean-up keeps a file saved in or beside a game player build in a sandbox** (w11741, lothsahn; found by the independent check of w11712). `Builds/w95-perf/bench.csv`,
  `Builds/<sha>-win/player/notes.md` or `.nightly-builds/<sha>/results/run1.csv` went with the build, because only builds in a worker's temp folder were asked.
  The rules for a sandbox's builds, the nightly lab's and the shared player cache now ask in the plan, right before the delete and after its rename, and
  list what they keep. A build with only its own files, its build script's and a run's output still goes. No setting changed.
- **A leftover temp folder with a note, a table or an archive in it is kept and listed** (w11741, lothsahn). With `smallLeavingsMode` "on", `tmp/w605-notes/findings.md` of a closed request
  went after 7 days, because only patches, diffs and saved games held such a folder. A package's readme, a player's own tables, logs and scripts still do not hold one.
