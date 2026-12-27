- **A timer or check-in set in a read-only ops job stays read-only** (w11657, lothsahn). A timer carried its job's person and
  requests but not the read-only limit of a diagnosis job, so a fire after that job had ended, or after another person's job
  took over, opened a job with full rights; the ops worker's `wake_me` had the same gap. The limit is now saved with the timer
  and the check-in: a job the fire opens is read-only, and in an open full-rights job only that turn is, the job having its
  rights again with its next message. A read-only turn may not reword a full-rights timer either. Timers saved before fire as
  they did. Docs: ops-worker.md, "Polls and waits: timers".
