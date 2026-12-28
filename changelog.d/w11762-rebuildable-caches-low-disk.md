- **A computer short of disk clears rebuildable caches though the stale-output clean-up only lists** (w11762): old build output of idle CI
  runners and released FFU slots, replaced scene archives, old tool copies and the like go on a low disk; workers' folders and whatever may
  hold work stay under `staleOutput`'s hold. `machines.cleanup.rebuildableCaches` (`on`, `warn`, `off`, per computer) is the way back.
  The clean-up line says which setting kept how many GB.
- **A project's page shows the computer's own clean-up** (w11762): its last pass and the switches in force come from the computer's main
  daemon, not from the project's daemon, which has them off by design.
