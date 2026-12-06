- **`ff-leftovers` no longer lists an idle FFU runner's job folder for deletion unless the disk is critically low** (w8691, follow-up of w8507).
  lothsahn, 2026-12-06: "Prune only stale build parts; delete the whole workspace only when critical." The daemon's low pass followed that
  since w8507, but `ff-leftovers check` and `folders` still gave `ffu-runners/<runner>/_work/<job>` a DELETE row after 15 minutes idle, so a
  clean-up worker on Linux or macOS could wipe a warm workspace (on LothDesktop the next job then paid 115 to 140 s of checkout and a cold
  build of up to 1815 s, measured in w8507). The row is now DELETE only while free space on the folder's volume is below the pool's critical
  line (`diskCriticalGB`, which the daemon writes into the clean-up facts); above it, or where the line is unknown, it is KEEP and names the
  stale-unit prune (rule `ffu-runner-target`). Needs each machine's daemon update: until then the line is unknown there and the row is KEEP.
