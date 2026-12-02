- **ff-pr sees CI runs GitHub's run search missed, and the shell guard lets Git Bash use /tmp on Windows** (w7771). `ff-pr
  merge` and `ff-pr status` read a head's runs with `gh run list --commit`, GitHub's filtered run search, which can miss runs
  for hours (it missed all four of ff-factory#1870's runs, pull_request and hand-started workflow_dispatch alike, so ff-pr said
  "no workflow run on this head yet" on a green head). When it finds none, ff-pr now reads the commit's check runs and each
  run they name by id, any event (pull_request, workflow_dispatch, push), as the blocked_on `ci:` watcher already did (w6158).
  Runs found that way count as green only when every workflow the pull request would run (its `pull_request` paths and
  branches filters read against the PR's files and base) has one; otherwise ff-pr waits and names the `gh workflow run` to start.
  In Git Bash on Windows `/tmp` is a mount of the shell's own `%TMP%`/`%TEMP%` (`usertemp`, what `cygpath -w` gives), the
  worker's `ffa-<session>` folder, so the temp-write fence (server/tmpWriteFence.ts) now judges `/tmp/x` there by that path:
  `rm -f /tmp/x` in a worker's own temp folder runs, while a `%TEMP%` in AppData's temp, `C:\Windows\Temp`, `/var/tmp` and
  PowerShell's `/tmp` (`<drive>:\tmp`) are refused as before. Tests: `prFlow.test.ts`, `tmpWriteFence.test.ts`.
