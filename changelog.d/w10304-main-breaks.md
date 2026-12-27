- **`ci_breaks` and the CI scoreboard count a lasting main break once and blame the right pull request** (w10304): a test
  that stays red over several batches is one break, owned by the first red batch, until a batch runs it green; the pull
  request a merged fix or revert names wins over the batch's guess; and main that does not compile is filed as a clash with
  a newer merge, with the error from the job's log. Runner-hours and red hours are no longer counted once per overlapping
  break ([docs/ci-metrics.md](docs/ci-metrics.md)).
