- CI (w11306): a test file that takes more than two thirds of its job's per-file limit (180 s on Windows, 150 s on Linux) is named in a
  warning with its time, before a slow runner takes it over the limit and turns an unrelated pull request red. The long files
  `server/machineDeployWin.test.ts` and `server/w11039GitNotRun.test.ts` are split in two each; no test or check changed.
