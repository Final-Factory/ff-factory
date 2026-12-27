- **A hung `npm ci` no longer holds an instance down, or every instance behind it** (w9520): the instance updater
  (`scripts/instance/update-all.ts`) now installs and builds the new commit in a staging worktree beside the running
  portal before it drains and stops it, and runs every npm step under a time limit (`installMinutes`, 20) and a
  no-progress check (`stallMinutes`, 8: no output and no change in node_modules or dist). A step that runs over is ended
  with its process tree, logged as `TIMEOUT`, rolled back when the portal was already stopped, and the batch goes on with
  the next instance; the commit is not marked failed and is tried again after `retryMinutes` (60). Also fixed: the
  updater kept no `down` record between passes, so a portal that stayed down was never started again (w8913).
