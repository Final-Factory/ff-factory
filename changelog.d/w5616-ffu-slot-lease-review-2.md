- **The ffu-slot lease's daemon waits with one-try runs and kills a run with what it started** (w5616, review w7766 of
  #1865; the lease stays off by default). A `take --wait` through the daemon is a `take` every 30 s, each marked as the
  daemon's writes only while it runs, not for the whole wait. A hang-up stops the wait and releases a slot taken in
  flight, never killing a run inside the lock. A run past 45 min is killed with its process group (Mac, Linux) or tree
  (Windows): `execFileOffThread` now honours `detached`, which execFile dropped.
