- **An ffu CI runner outside `<root>/ffu-runners` can be re-made inside it while idle** (w7019, lothsahn: "1. Yes move
  it. 2. Yes can delete one file 3. Go on BEAST"). Under `daemon.json` `runnerPlace: "move"` (unset is `"warn"`, stage 1)
  the daemon copies such a runner with its registration into `<root>/ffu-runners/<name>` while it runs no job, points its
  scheduled task (Windows), systemd user unit (Linux) or LaunchAgent (macOS) at the copy, ends the old listener (refused
  if a job started), starts the copy and checks it listens for 6 minutes. On Windows it then points the Startup file that
  starts the runner at logon at the copy, and starts the copy again if no listener runs for it at two looks. The stop
  checks the listener's worker and log itself, milliseconds before the end. Anything that fails puts it back, a step per look, never ending a listener that
  runs a job; the old folder is never written. Docs: self-recovery.md. Tests: `w7019RunnerMove.test.ts`.
