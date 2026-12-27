- **The clash check in `ff-pr merge` runs for every ffu pull request while no CI hold is on, reverts aside** (w11479, lothsahn).
  It skipped every request linked to a red-trunk one, although the trunk was green: a live question about four open ffu
  pull requests answered "it fixes a red trunk" for each.
