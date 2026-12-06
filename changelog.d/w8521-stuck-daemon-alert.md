- **A daemon process that won't end is now told to a person** (w8521, follow-up to w8513; lothsahn: "if it can't be killed,
  alert instead"). The Windows supervisor writes each daemon it could not end (stuck mid-exit, its kill refused) to
  `logs/supervisor-reboot.json` with its pid, when and why, while it still runs. The portal tells the orchestrator and the
  host's devices once per pid, including the common case where a fresh daemon links beside the old process at once, and
  once per stuck episode whose reboot a guard held back. A leftover is still told after the supervisor restarts (an
  update). The machine's panel shows the pid. A machine offline 30 minutes whose daemon was last seen stuck is alerted
  even with no work waiting on it, and the alert says a daemon process would not end, not sleep or the network. Takes effect at each Windows machine's next update (supervisor) and the
  next portal deploy (alerts). Tests: `supervisorWinReboot.test.ts` (real PowerShell, a daemon that ignores the kill),
  `machines.test.ts`.
