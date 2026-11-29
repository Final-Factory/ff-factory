- Runner move (w7019): Windows PowerShell 5.1 turned the single scheduled task that starts a runner into one object that
  has no list count, so the move refused every runner started by exactly one task (BEAST's ffu-beast: "scheduled tasks
  start C:\Users\rydin\ffu-runner ... not moved by this"). Each task lookup is now wrapped in a list, and a test runs
  the scripts under the real powershell.exe 5.1 with one task.
