- **A machine update's report confirms a Dev Drive grow from the machine** (w9543, lothsahn: "Please update the grow job so
  you can get positive confirmation in the future"). An update naming `dev_drive_max_gb`, `dev_drive` or `move_to_dev_drive`
  prints a `Dev Drive report:` block read on the machine: the VHDX, the maximum and the volume's total and free GB before and
  after, and the outcome (made, already that size, asked of the daemon, refused for a smaller size or too little host disk,
  waiting on the administrator prompt for the grow task, failed with the error). The `[machine update]` message keeps it whole
  and shows `~ devDriveMaxGB: 200 -> 280` under Settings; a grow left to the daemon shows its word (grown with the measured
  size, deferred with what holds it, failed), and the requester's orchestrator gets a follow-up once it grows. A tray pause
  gates neither the update nor the grow (read in the code). Windows only (a Dev Drive is a Windows feature). Docs:
  worker-install.md ("Growing the drive"), ops-worker.md. Tests: `devDriveReport.test.ts`, `opsWorker.test.ts`,
  `machineGuard.test.ts`.
