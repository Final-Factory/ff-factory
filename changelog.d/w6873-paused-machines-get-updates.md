- **A paused machine still gets its updates; pause only stops work dispatch** (w6873, lothsahn): the audit found the deploy
  rollout, ops_worker `machine_update`, the daemon's `self_update` and the drift check never read the pause (LothLaptop,
  paused, took update job c43d1cd9 on 2026-11-28). New tests (`server/w6873PausedMaintenance.test.ts`) keep it so, and keep
  pause holding new work, resumes and pair legs. `list_machines`, the dispatcher's rules and docs/machines.md now say so.
