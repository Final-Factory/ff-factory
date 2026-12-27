- **A worker's process is no longer restarted under a running nightly whose builds go to the shared player cache** (w11689):
  since 2026-12-25 (w11425) `nightly.sh` rewrites its state file's `builds` to the machine's player cache when its build step
  begins, and the daemon tied a night to its worker by that folder alone, so the w8417 hold (and `switch_branch`'s refusal,
  w3626) lost every night from then on; on 2026-12-27 at 10:04Z that ended LothDesktop's night under worker d8b37e1a. A night
  now also counts for the worker its state names (`workerSession`). When it is not known whether a night runs, a move waits
  and the log says so: a machine that has not reported since the portal started, a report over 5 minutes old, a state file or
  folder that cannot be read. The default nightly folders are read beside configured ones. Needs a portal deploy and the
  daemons' update.
