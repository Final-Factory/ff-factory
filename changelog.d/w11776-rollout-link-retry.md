- **A machine update lost with its daemon's link is sent again by itself** (w11776, lothsahn). m5 fell asleep under a rollout's
  update on 2026-12-28; the rollout failed it for good and no later wake got it. Now an update whose link dropped is sent
  again on the daemon's next hello, however often the laptop sleeps, and one a connected daemon never answers is sent 3 more
  times (5, 10, 20 min) before it is failed. `list_machines` shows the update still due, and `ops_worker machine_update` says
  whether anything will send a lost update again. Docs: ops-worker.md.
