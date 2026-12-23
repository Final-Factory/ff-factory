- **A running job keeps its bench ticket across a daemon restart** (w10523, lothsahn). On LothDesktop on 2026-12-23 a daemon
  update ended the helpers that held six running jobs' tickets, and 15 minutes later an exclusive timed run was granted beside
  a batch Unity. A worker's ticket is now taken with the queue's `hold --keep`, so the queue keeps it while its job runs, and
  the daemon puts a new helper on the same ticket (same grant time; never a revoked one). `unity-slot run` logs the loss and
  the recovery. The Windows update no longer ends these helpers, and a daemon that stops ends its timed leg's player.
  Docs: unity-lifecycle.md.
