- Clean-up (w10337): three rules now remove instead of only logging: a Library seed nothing seeds from, a stopped worker's unchanged
  checked-out files (its next start puts them back), and a closed worker's clone once its unpushed work is on rescue branches. An
  unused seed goes after an hour while the disk is low, else after a day. daemon.json `unusedSeedMode`, `pausedClonesMode` and
  `closedCloneRescueMode` take `warn` or `off`.
