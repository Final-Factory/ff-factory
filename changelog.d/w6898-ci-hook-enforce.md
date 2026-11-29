- **The ci-park hook refresh now enforces by default** (w6898, for lothsahn; warn stage #1611, w6847). `daemon.json`
  `ciHookRefresh` unset now rewrites a runner's stale `bench-hook/bench_queue.py` and `ci_runner_hook.sh` from the game
  repo's origin/master (inside the worker root, over an earlier blob only, as before); `"warn"` goes back to logging
  `would refresh` only. It writes only while runner ownership is enforced (w6853, w6861): under `runnerOwnership: "warn"`
  it logs `would refresh ... runner ownership is warn-only here` instead, so on BEAST, whose root `F:\ffw` holds the other
  instances' roots, one daemon never writes another's runners. Tests: `hookRefresh.test.ts`.
