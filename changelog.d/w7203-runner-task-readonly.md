- Runner move (w7203): BEAST's `\ffu-runner` scheduled task was registered from an elevated session, so Administrators
  own it and rydin may only read it; the daemon copied the runner, then `Set-ScheduledTask` was denied and the move was
  put back and marked failed. The check before a Windows move now also reads the task's security descriptor and refuses
  (`FFW-TASK-READONLY`) before anything is copied when the daemon's user may not change the task, naming the elevated
  step that fixes it (ffu's `tools/ci-runners/grant-runner-task.ps1`). A move that failed only on that denial is tried
  once more once the check passes.
