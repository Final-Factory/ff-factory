- **The daemon reads a runner's `.runner` as a regular file everywhere** (w8241, lothsahn; follow-up of w8106). The CI hook
  refresh and install (`machine/hookRefresh.ts` readText, which also reads the runner's `.env` and its hook files) and the
  adopt's "is this runner already listening" check (`runnerAdopt.ts` runsAs) now read through readRegularFile: a FIFO a job
  plants at a file they read is refused without the daemon waiting on it, and a link there is never followed. (The hook
  refresh's write of a temporary file beside a hook file is not yet hardened: a follow-up.)
