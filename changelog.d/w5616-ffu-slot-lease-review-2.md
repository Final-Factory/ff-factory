- **The ffu-slot lease's daemon waits with one-try runs and kills a run with what it started** (w5616, review w7766 of
  #1865; the lease stays off by default). A `take --wait` through the daemon is a `take` every 30 s, each marked as the
  daemon's writes only while it runs, not for the whole wait. A hang-up stops the wait and releases a slot taken in
  flight, never killing a run inside the lock. A run past 45 min is killed with its process group (Mac, Linux) or tree
  (Windows): `execFileOffThread` now honours `detached`, which execFile dropped.
- **The lease's hang-up gives back only the slot that look took** (w5616, review w7786 of #1875). It releases that
  slot by name, and not one the worker held before the take. A busy lock's exit 5 reaches no worker on a release or
  sweep either, notices said between the looks of a wait reach the worker once, and a detached start keeps
  execFile's timeout, maxBuffer and abort.
