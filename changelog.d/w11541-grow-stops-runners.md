- **Growing a Dev Drive no longer crashes the CI runners on it** (w11541). The grow waits for a runner that has a job, stops
  every idle runner on the drive before the drive is detached, and starts each afresh once it is back. Before, a runner that
  outlived the detach was taken for running, never started again, and crashed minutes later (`Runner.Listener.exe` c0000006,
  LothDesktop 2026-12-25). Tests: `server/machineGuard.test.ts`.
