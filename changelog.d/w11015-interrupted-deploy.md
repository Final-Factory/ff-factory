- **A portal restart in the middle of an automatic deploy no longer blocks the next ones** (w11015, lothsahn). On
  2026-12-24 something restarted the portal 49 s into a deploy's drain; the deploy that never landed was waited for 90
  minutes, and its left-over `update.prepared.json` held deploys with no limit. A starting portal now compares its commit
  with the pending deploy, and when it did not land and nothing of it is still going, records it as `interrupted`, clears
  it and deploys `main`'s newest commit after 2 quiet minutes (CI and idle coordinators still needed). Three in a row: the
  commit is given up with a warning. The updater also counts as running while it builds (`activating`). A package upgrade
  no longer restarts the portal's services or tailscaled (needrestart), and every stop systemd is asked for leaves a
  journal line saying what asked (`fff-stop-note`).
