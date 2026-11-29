- **The daemon keeps each CI runner's ci-park hook copy fresh** (w6847, for lothsahn: "keep the copies fresh"). The game
  repo's job-started hook runs copies of `bench_queue.py` and `ci_runner_hook.sh` in `<runner>/bench-hook/`, taken at
  install; copies from before w5545 read `<root>/tmp/bench.lock` and parked no job during an exclusive timing (biscuit
  w6839, BEAST w6841/w6849). Every 10 minutes `machine/hookRefresh.ts` compares each installed copy with the game repo's
  origin/master in the main clone and rewrites the files that differ (atomic rename, CRs stripped from the shell hook),
  skipping operations runners, runners another instance owns and runners with no hook (a first install stays the
  installer's step: it needs `.env` and a listener restart). `daemon.json` `ciHookRefresh`: `enforce` (default), `warn`,
  `off`. Tests: `hookRefresh.test.ts`.
