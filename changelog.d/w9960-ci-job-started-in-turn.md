- **A CI job that starts inside an exclusive bench turn marks the ticket** (w9960, lothsahn). On biscuit on 2026-12-19 a
  job the ci-park hook had parked ran from 10 minutes into w9902's t00000641 and 3 minutes into t00000647. The hook's
  45-minute bound counted from the job's first park across back-to-back tickets (fixed in the game repo,
  FinalFactory#4861). The daemon's bench runners now notice any job that runs during a turn and was not running at the
  ticket's first look: a parked one the hook let go, or a new one no hook parked. Each such job is logged once
  ("bench runners: warn: <ticket>: a CI job started inside the turn") and gets a JSON line in
  `<root>/daemon/bench.queue/<ticket>/ci-started` (`writeCiStarted`). The game repo's `bench_queue.py timed` turns each
  line into a warning in its holder's output, so a timed leg drops the samples taken since. Tests:
  `benchRunners.test.ts` (w9960).
