- **A CI runner whose live environment drifted from what the daemon wrote is healed** (w7013, lothsahn: "If we run into a
  problem on one worker and solve it, it should be solved for all workers"). After the one restart for a runner's temp folder
  (w5834 Linux, w5999 macOS and Windows), a listener still seen with another TMPDIR, TEMP or TMP or with
  DOTNET_EnableDiagnostics on is restarted once more while idle, once per value seen and at most 3 times a day, never
  mid-job and only by the install that owns the runner (w6853). m5's lens-scout job had stayed loaded with ben-factory's
  TMPDIR for good (w7012). Staged: `daemon.json` `runnerEnvHeal` unset is `"warn"` (logs "would restart it once"),
  `"enforce"` heals, `"off"` neither, read at every look. Every line starts `runner units:`. Docs: self-recovery.md. Tests:
  `w5999RunnerEnv.test.ts`, `w5263RunnerUnits.test.ts`.
