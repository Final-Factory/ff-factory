- **Live kernel dumps go back to Windows' own folder, and the prune task is gone** (w9528, lothsahn: "Please put it back to the
  default folder", "keep 3 snapshots instead of 1. Remove the daily cleanup task"). `devdrive.ps1 ensure` keeps the three
  `CrashControl\FullLiveKernelReports` values w9489 set (`FullLiveReportsMax` 3, `SystemThrottleThreshold` 0,
  `ComponentThrottleThreshold` 24), no longer sets `LiveKernelReportsPath`, and removes it where it is the `<host folder>\livedumps`
  w9489 set, so Windows writes to `C:\Windows\LiveKernelReports` again. It unregisters `ffsb-helper-livedumps` and deletes
  `<host folder>\livedumps` only if empty and not on the system drive; the helper's `livedumps` action is gone. An update that
  finds the task or the value asks one administrator prompt to take them away (none when elevated). Tests: devdrive.test.ts,
  helperAsks.test.ts.
