- **An ffu-slot run's watchdog no longer leaves its `sleep` behind on Linux** (w8999, ben: the flaky w5616 end-to-end test,
  "the run's watchdog sleep outlived the run"). The watchdog's TERM trap now ends its sleep with KILL. dash (Linux's
  `/bin/sh`) keeps its own TERM handler in a forked child until the child resets its traps. A TERM that lands in that gap
  is lost at the exec, so the sleep ran its whole limit (45+ minutes on a worker): 12 left in 1,600 TERMs on biscuit. A
  new test stands in a sleep that ignores TERM and checks the trap still ends it, under every shell present.
