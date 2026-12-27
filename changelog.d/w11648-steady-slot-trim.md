- **A small computer's build slot makes its own room** (w11648): on a computer with `steady_ffu`, the main daemon removes old build
  output from a released FFU slot when the disk is low or refused a worker, also while the stale-output clean-up only lists. It never
  touches a held slot, a checkout or a temp folder. `machines.cleanup.steadySlotTrim` `off` stops it.
