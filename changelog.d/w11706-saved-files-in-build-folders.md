- **The clean-up no longer takes files a worker saved in a build folder** (w11706, lothsahn; found by w11704's review of w11679). A clone's
  or a loose `target/results/bench.csv`, `target/plot.png` or `build/report.html` went with the build folder, and the idle-cache, size-cap,
  running-worker and finished-worker rules took a whole cargo target without looking. One check (`server/savedInBuild.ts`) now
  answers for all of them; a target with a saved file loses only `debug/` and `release/`. A clone also stays for a rebase that stopped
  half-way with edits set aside, and for new files when it is set not to list them; a file named "... (unreadable)" counts as a file.
  What is still not kept is listed in docs/self-recovery.md. No setting changed.
