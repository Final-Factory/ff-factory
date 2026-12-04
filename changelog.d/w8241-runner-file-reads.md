- **The daemon reads a runner's `.runner` as a regular file everywhere** (w8241, lothsahn; follow-up of w8106). The CI hook
  refresh and install (`machine/hookRefresh.ts` readText, which also reads the runner's `.env` and its hook files) and the
  adopt's "is this runner already listening" check (`runnerAdopt.ts` runsAs) now read through readRegularFile: a FIFO a job
  plants in the runner's folder is refused without the daemon waiting on it, and a link there is never followed.
