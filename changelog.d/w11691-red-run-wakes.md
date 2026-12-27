- **A red run wakes a pull request's worker only for what it must do, and says what failed** (w11691, lothsahn). The wake and
  `ff-pr merge` on red now show the log's verdict lines (at most 8), not only the run's id. When ffu's gate says every failure
  is not the pull request's and an open request already fixes those tests, the pull request waits for that fix with its worker
  asleep; once it merges, the CI queue merges today's trunk in and starts one run. A failure nobody is fixing is never run
  again by FF Factory: it wakes the worker, as do the pull request's own failure and a conflict. The queue no longer merges the
  trunk into a branch while its worker is in a turn or has commits not pushed, and the worker's rules no longer say a held
  CI wakes it to merge the base itself. Docs: orchestrators.md, "What a red run wakes its worker for".
