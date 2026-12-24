- **Main breaks are counted by their true cause, with the old count kept beside the new one** (w10822): `ci_breaks` and the CI scoreboard
  read the runner's rerun-alone verdicts from the job logs, so a red main batch whose tests passed alone reads flaky, one ended by a machine
  kill reads infrastructure, and a break nobody was found to have caused shows `not established` instead of the merge at the head of the batch.
  The new `merge_breaks_per_merged_pr_pct` leaves out flaky tests and infrastructure; it is lower because of how it counts, not because main improved.
