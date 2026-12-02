- **`ffu_runner_adopt` closes the round-3 review's leftovers** (w7705, after w7650). The Windows daemon now:
  - lists the scheduled tasks again just before the installer, and stops with only its new folder removed if a task of
    the runner's name appeared meanwhile;
  - refuses the adopt when any `Runner.Listener.exe`'s command line cannot be read, or its folder is not a drive path,
    since where it runs from is unknown;
  - on an installer timeout, ends the installer's whole process tree with `taskkill /T /F`, and removes what it made only
    once that end is confirmed; otherwise it keeps the folder and task and says so, and it never waits on the run
    unbounded;
  - checks the `.env` paths by each key's last value, as the runner reads it;
  - turns control characters in its adoption log line (the caller's `why`, the answer) into spaces.

  Needs a portal deploy and the Windows machines' daemon update (docs/machines.md, "Adopting a registered ffu runner").
