- **The Windows install end-to-end test runs in about a third of the time** (w7197): its throwaway home moves from the tests'
  temp folder on the GitHub runner's C: drive to the runner's work drive (`RUNNER_TEMP`, D:). npm ci there unpacked its 6,236
  files in 45 s on C: and in 7 s on D:, and server/machineDeployWin.test.ts went from 95-103 s to about 62 s against the
  Windows shard's 180 s per-file limit. Every other test keeps the C: temp folder (a w5717 test is refused a rename under
  D:\a\_temp). The test runs only on GitHub's runners (CI=true), so nothing is written on our own machines. Tests only; no
  deploy needed.
