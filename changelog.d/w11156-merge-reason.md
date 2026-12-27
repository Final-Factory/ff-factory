- **Each pull request the portal merges in a repo with `freshBeforeMerge` (ffu) says once in the journal why it merged
  without a further freshness recheck** (w11156, lothsahn): the pull request, its head, the reason and the rechecks used
  (`merged Final-Factory/ffu#3107 at 1a2b3c4d5e without a further freshness recheck: the recheck cap is reached; rechecks used
  2/2`). Search the journal for "without a further freshness recheck". A merge GitHub answered with an error has the reason in
  its failure line, and an automatic revert in its own merge line. Logging only: what merges, and when, is unchanged.
