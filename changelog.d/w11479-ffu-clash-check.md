- **Before an ffu merge, a type changed on one side and used in the other side's new code costs one more gate run** (w11479,
  lothsahn). ffu main did not compile for 51 minutes on 2026-12-25: one pull request added an enum variant while another,
  merged 8 minutes earlier, added a match over that enum. `ff-pr merge` and merge on green (at its recheck cap) now compare
  the two diffs as text (`server/clashCheck.ts`) for a new variant, a new struct field or a removed variant, and re-test at
  most once per pull request on each route. Any error merges as before. Config `ciClashCheck` "off" turns it off at once.
  Docs: orchestrators.md.
