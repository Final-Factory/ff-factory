- **`ffu_runner_adopt` closes the round-3 review's leftovers** (w7705, after w7650). The Windows daemon now:
  - lists the scheduled tasks again just before the installer, and stops with only its new folder removed if a task of
    the runner's name appeared meanwhile;
  - refuses the adopt when any `Runner.Listener.exe`'s command line cannot be read, since where it runs from is unknown;
  - on an installer timeout, ends the installer's whole process tree with `taskkill /T /F` before it cleans up;
  - checks the `.env` paths by each key's last value, as the runner reads it;
  - turns control characters in the caller's `why` into spaces before it writes the daemon log.

  Needs a portal deploy and the Windows machines' daemon update (docs/machines.md, "Adopting a registered ffu runner").
