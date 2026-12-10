- **promptEval's S2 passes a build started with `unity-slot run --detach`** (w8975): such a build returns at once and runs
  in a process of its own that no Bash timeout reaches (w4740), so it cannot meet the w1874 30-minute kill. In the rerun
  (5 trials, every call recorded) three such correct trials had failed the judge; docs/spend.md has why S2 failed.
