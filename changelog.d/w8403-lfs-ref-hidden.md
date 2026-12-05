- **A worker's own git-lfs no longer hard-links the main clone's LFS objects into its slot repo** (w8403, the gap w8371's
  audit found in w8365's sweep). Measured on macOS, Linux and Windows: after the sweep, a worker-side `git checkout -- f`,
  `git restore`, `git lfs checkout` or `git lfs pull` linked the object it needed from the main clone's store, and the
  name stayed until the next switch or daemon start. A slot's `objects/info/alternates` is now written with a trailing `/`:
  git reads the same objects, git-lfs no longer finds the main clone's LFS store through it, and the daemon's own
  checkouts get the store back through `GIT_ALTERNATE_OBJECT_DIRECTORIES` so they stay warm. Existing slot repos are
  rewritten at their first sweep (each daemon start). Applies at each daemon's next update.
