- **An ffu CI runner outside `<root>/ffu-runners` can be re-made inside it while idle** (w7019, lothsahn: "1. Yes move
  it. 2. Yes can delete one file 3. Go on BEAST"). Under `daemon.json` `runnerPlace: "move"` (unset is `"warn"`, stage 1)
  the daemon copies such a runner with its registration into `<root>/ffu-runners/<name>` while it runs no job, points its
  scheduled task (Windows), systemd user unit (Linux) or LaunchAgent (macOS) at the copy, ends the old listener, starts the
  copy and checks it listens for 6 minutes. On Windows it then deletes the one Startup file that still started the old
  folder. Anything that fails points the start back at the old folder, which is never written. Docs: self-recovery.md.
  Tests: `w7019RunnerMove.test.ts`.
