- Runner start (w7115, warn only): the daemon now writes one standard start file for the ffu CI runners in the machine's
  host folder (the parent of its own folder, for example `D:\work\ffw\runner-start\start-runner.cmd`), which waits up to
  10 minutes for a runner's start script before running it, so a runner whose Dev Drive attaches late still starts. It logs
  what each runner's logon start runs. It changes no runner's start entry yet; `runnerStart: "off"` in daemon.json stops it.
