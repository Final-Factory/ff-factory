- **Seven tests that failed only in a Mac worker's shell pass there** (w11758, lothsahn). Six (`abandonedGit`,
  `w4588TimedHelperSweep`) run `ps`, which the worker fence refuses on a Mac; their reads now fall back to the daemon, as
  `ff-leftovers` does (`server/testProcs.ts`), and `endGits` takes its two reads as a parameter. The seventh (`safeGit`, w5996)
  failed when its file was run without `npm test`: the worker's own git settings stayed in its environment, so the file now
  loads `scripts/testEnv.ts` itself. No assertion changed, no test is skipped, and the daemon behaves as before.
