- **Twelve more tests hold up under a machine-wide stall on Windows** (w6852, after w6834): each failed 1 to 6 times in w6834's
  eight full runs on loaded BEAST. The /api/health test under a hung GPU probe now proves the handler never waits on the
  probe without a clock (a test-only `FFSB_GPU_PROBE_TIMEOUT_MS` keeps the probe in flight until the test releases it), and
  its 100 ms bound is a timing test that runs only with `FF_TIMING_TESTS=1`. The others had a race in the test (a status
  ask that made the worker busy, a reused Windows pid, a stand-in host that never exited, a process tree left holding a
  folder, a 0.3 s timeout on the wrong leg) or a wait-for-condition deadline a stall outran; no assertion was loosened.
