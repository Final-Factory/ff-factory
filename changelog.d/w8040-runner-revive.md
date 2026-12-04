- **A dead runner is started again on Windows** (w8040, lothsahn: "Why is FFU beast 2 offline again?"). Under
  `runnerEnvHeal` "enforce", a runner registered in `<root>/ffu-runners/<dir>` with no listener for two looks in a row is
  started with its scheduled task or `run.cmd`, at most every 10 minutes and 4 times a day (kept across daemon restarts),
  never under a load-gate hold, during a runner move, while a job still runs from it, for a Windows service, or when its
  registration runs from another folder; "warn" says it would. Before it, ffu-beast-2 stayed offline 5.6 hours on
  2026-12-03 after its listener was ended mid-job. Docs: self-recovery.md. Tests: `w8040RunnerRevive.test.ts`.
