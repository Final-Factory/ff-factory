- **Test history no longer calls a CI failure false when a commit fixed it** (w11789): the labeller compared each commit
  with today's main, so once a pull request had merged, every pair of its commits read as "nothing changed" (71 failures of
  ffu PR #2925 were marked false though the next commit fixed them). It now compares the failing commit with the passing
  one, checks whether main moved between the two CI runs, and counts a pass only on the OS that failed. A change it cannot
  tell is `unknown`, never `fp`. `test_history` `relabel` now recomputes CI labels too (dry run by default, undo by batch).
