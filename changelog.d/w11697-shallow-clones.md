- **`ff-pr merge` checks an ffu pull request from a shallow clone too** (w11697, w11479, lothsahn). In the stale files check's first day,
  6 of 144 merges went in with neither it nor the clash check: the worker's clone was made with `--depth` and lacked the
  history both compare. They now read it from a temporary copy without file contents (11 to 18 s and 30 MB on ffu). Docs: orchestrators.md.
