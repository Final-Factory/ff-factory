- **ff-pr sees CI runs GitHub's run search missed, and the shell guard lets Git Bash use /tmp on Windows** (w7771). `ff-pr
  merge` and `ff-pr status` read a head's runs with `gh run list --commit`, GitHub's filtered run search, which can miss runs
  for hours (it missed all four of ff-factory#1870's runs, pull_request and hand-started workflow_dispatch alike, so ff-pr said
  "no workflow run on this head yet" on a green head). When it finds none, ff-pr now reads every page of the commit's check
  runs and each run they name by id, any event (pull_request, workflow_dispatch, push), as the blocked_on `ci:` watcher
  already did (w6158). Runs found that way count as green only when every workflow the pull request would run has one: the
  merge commit's workflow files (the head's copy of one the PR adds or changes, the base's copy of the rest, one it deletes
  left out), their `pull_request` paths and branches filters read against the PR's files and base (no path filter over 300
  files). Otherwise ff-pr waits and names the `gh workflow run` to start, or says a workflow new in the PR cannot be started
  that way. `globRegex` no longer reads `?` (in GitHub filters it means "zero or one of the character before"), so a filter
  with it counts as running.
  In Git Bash on Windows `/tmp` is a `usertemp` mount shared by every bash of the machine: the temp folder of the user's first
  MSYS process, usually some agent's `ffa-<session>` (w603), not the shell's own `%TMP%`. The temp-write fence
  (server/tmpWriteFence.ts) now asks Git's `cygpath -w /tmp` (kept 30 s, only when a Bash command names /tmp) and judges
  `/tmp/x` as that folder: inside the worker root it runs; elsewhere (AppData's temp, `C:\tmp`) it is not mapped and is
  refused; when cygpath cannot answer it is refused as before. `C:\Windows\Temp`, `/var/tmp`, PowerShell's `/tmp`
  (`<drive>:\tmp`) and a `/tmp` inside a nested `powershell -Command` or `cmd /c` stay refused. Tests: `prFlow.test.ts`,
  `ciPaths.test.ts`, `tmpWriteFence.test.ts`.
