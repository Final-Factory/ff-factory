- Runner start (w7115, warn only): the daemon now writes one standard start file for the ffu CI runners in the machine's
  host folder, where its own folder is kept off a drive that attaches after boot (`D:\work\ffw\runner-start\start-runner.cmd`
  on LothDesktop, `C:\ffw-anchor\runner-start\start-runner.cmd` on BEAST), which waits up to
  10 minutes for a runner's start script before running it, so a runner whose Dev Drive attaches late still starts. It logs
  what the logon start of each ffu runner the install owns runs. It changes no runner's start entry yet; `runnerStart: "off"` in daemon.json stops it.
