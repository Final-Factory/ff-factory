- **Per-computer work settings: noBuildWork, noLoadTests, noGpuWork** (w8509; lothsahn: "lothLaptop can do build and test
  work. It just can't run load tests or stuff on its integrated GPU", and "We should have a no build work setting per
  worker, and you should be able to control all 3 settings ..."). w8420's hard-coded `NO_BUILD_WORK` is gone: LothLaptop
  takes CPU builds, CPU tests, FFU work and headless agent work again (still off `placement.prefer`, so overflow only).
  noGpuWork bars game-repo work (Unity editors), Live view, pair runs and game players, timed runs, player builds and
  window or capture work; noLoadTests bars load, stress, soak and CPU-saturation tests (timed runs are GPU work, so BEAST keeps them); noBuildWork bars all build
  and test work as w8420 did. Defaults with nothing set: LothLaptop noLoadTests and noGpuWork, BEAST noLoadTests ("Avoid
  load tests on beast as it has a failing CPU"). The new `machine_settings` tool (dispatcher and personal orchestrators)
  sets, clears and reads them at runtime; entries persist on the machine record, are logged with who and why, and steer
  only new work. `list_machines` shows all three per computer. Docs: machines.md ("A computer's work settings"),
  orchestrators.md. Tests: `server/w8509WorkSettings.test.ts`.
