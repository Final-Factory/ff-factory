- **The CI scoreboard shows main's break rates over covered merges only** (w10994, lothsahn). The rates divided by every merge,
  also those no finished full run of main had tested yet, so they read low while a batch ran. `ci_scoreboard` and the CI page
  now also show both rates over the merges a finished green or red full run holds (by commit ancestry), how many are not covered
  yet and the age of the oldest, and the median and p90 time from a merge to the end of its covering run. The old figures are
  unchanged. Docs: ci-metrics.md.
