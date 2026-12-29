- **A project's worker's runaway FFU build is ended by its own project's daemon** (w11819, lothsahn). The main daemon ends only
  its own portal's workers' builds, and every project's daemon had `slotGrowthStopMode` off, so nobody could end such a build of a
  project's worker. The main daemon still does all the measuring; it now hands the build to the project's daemon, which checks
  the process, the worker and the drive itself before it ends anything (`machine/slotGrowthHand.ts`). New switch
  `slotGrowthHandMode`, `warn` by default: both daemons only log what would end. It never does more than `slotGrowthStopMode`.
