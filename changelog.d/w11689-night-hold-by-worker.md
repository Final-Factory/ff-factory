- **A worker's process is no longer restarted under a running nightly whose builds go to the shared player cache** (w11689):
  since 2026-12-25 (w11425) `nightly.sh` rewrites its state file's `builds` to the machine's player cache when its build step
  begins, and the daemon tied a night to its worker by that folder alone, so the w8417 hold (and `switch_branch`'s refusal,
  w3626) lost every night from then on; on 2026-12-27 at 10:04Z that ended LothDesktop's night under worker d8b37e1a. A night
  now also counts for the worker its state names (`workerSession`). The daemon also reports its nights
  right before each turn's end, when a move may follow at once. When it is not known whether a night runs (no report since the
  portal started or the link dropped, one over 5 minutes old, a state file or folder that cannot be read), a move, an idle stop
  and a reclaim wait and the log says so; an account move waits 10 minutes at most, the rest 36 hours. The default nightly folders are read beside configured ones. Needs a portal deploy and the
  daemons' update.
