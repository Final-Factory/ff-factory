- **The lease's ffu-slot run ends at its own limit, and a refused hang-up release keeps the slot** (w5616, review w7796
  of #1875; the lease stays off by default). A run the daemon started carries a limit a minute past the daemon's, and on
  a Mac or Linux a watchdog in its own process group kills it with what it started there, so a daemon restart no longer
  leaves one running. When the worker that asked hangs up and the slot's release is refused (uncommitted changes), the
  slot stays the worker's and is said so, not "given back". Windows CI now runs the lease's tests too.
