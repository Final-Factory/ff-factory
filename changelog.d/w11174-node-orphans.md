- **A finished worker's orphaned node programs are found by session and ancestry, not spared for the node they run**
  (w11174, lothsahn). On biscuit two programs of a hanging test ran for days on the daemon's own node, which the leftovers
  sweep spares by path, and light folder agent6 and three more folders could not be cleaned. `machine/nodeOrphans.ts`
  and a pass after the sweep judge those by session and ancestry; the daemon, agent hosts, live workers, CI jobs and anything unreadable or
  unattributed stay spared. It only logs at first: daemon.json `env` `FF_NODE_ORPHANS` is `log` (default), `end` or `off`.
  `ff-leftovers folders` and `check` now say KEEP, with the pid and program, while a program runs in the folder. Docs:
  machines.md.
- **Windows: the leftovers sweep tells two daemons on one install folder apart** (w11174): it read each process's
  `FF_DAEMON_SCOPE` and dropped it, so one daemon could end what a stopped worker of the other left. Now it spares it, as on
  Linux and macOS.
