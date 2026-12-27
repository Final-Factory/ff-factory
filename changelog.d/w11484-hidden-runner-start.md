- **A CI runner that FF Factory starts again no longer opens a terminal window on Windows** (w11484, lothsahn). LothDesktop's
  two runner tasks run `cmd` itself, so after a runner died and the daemon started its task, a visible Windows Terminal window
  stayed open as long as the runner ran. A task is now used only when its program is `conhost --headless`; otherwise the
  daemon starts the runner's own `run.cmd` hidden. No task is changed (`machine/runnerStart.ts` `TASK_IS_HEADLESS`).
