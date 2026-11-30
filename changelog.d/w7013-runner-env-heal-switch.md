- **`machine_update runner_env_heal`** (w7013): sets daemon.json `runnerEnvHeal` (`off`, `warn` or `enforce`) on any OS
  by an update, as the other switches do (installer `--runner-env-heal`, install.ps1 `-RunnerEnvHeal`), so the runner
  environment heal can be turned on with lothsahn's go and back to `warn` without anyone at the machine. Tests:
  `opsWorker.test.ts`, `worker-install.test.ts`, `linkJob.test.ts`.
