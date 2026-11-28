- **Two warn-only checks on the bench lock's runner pause** (w6837, for lothsahn: "How do exclusive locks prevent ffu
  runners from running at the same time? They'll invalidate performance results").
  - `BenchRunners` rechecked each listener it had just paused against `procs()`, the daemon's listing cached up to 5 s
    (machine/sandboxes.ts), so the recheck's "busy" half saw the same listing the pause was decided on; only the
    listener-log comparison could catch a job taken in that instant. A new `freshProcs` dependency (the uncached listing
    the load gate already uses) is read for that recheck, and a listener it shows running a job the cached listing missed
    is logged as `bench runners: warn: ...`. The listener stays paused as before; continuing it is a separate step.
  - The game repo's ci-park job-started hook runs a copy of bench_queue.py taken when it was installed, and nothing
    refreshes it. A copy from before w5545 (2026-11-25) looks for tickets in `<root>/tmp/bench.lock` and parks no job
    (BEAST's two runners, 2026-11-28, w6841). Once a ticket, each runner whose `bench-hook/bench_queue.py` is such a copy
    is logged as `bench runners: warn: ... predates the moved bench queue`.
  Tests: `benchRunners.test.ts`.
