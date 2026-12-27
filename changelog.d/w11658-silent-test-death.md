- **A test file whose process crashes in CI now says so, with the crash's native stack** (w11658, lothsahn). On run
  52074762128 `machine/childFenceStart.test.ts` ended with a bare "test failed": its node died partway through the test, and
  neither the signal nor the crash dump was kept. The in-flight reporter (`scripts/test-inflight-reporter.ts`) now adds the
  signal or the exit code when a file ends with no failing test, and a failed Linux unit shard prints the native stack of each
  process that crashed (`scripts/ci-crash-stacks.sh`; stacks only, a core is never uploaded). This does not fix that crash: it
  did not come back in over 2,000 runs of the test, so its cause is still open.
  Also: the `ownerMachines` hub test says a computer's hello only once the hub has read the test's own edit of `projects.json`
  (the hub looks at such files about once a second, so an early hello was used up and the test waited 60 s for nothing).
