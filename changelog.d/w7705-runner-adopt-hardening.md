- **`ffu_runner_adopt` closes the round-3 review's leftovers** (w7705, after w7650). The Windows daemon now:
  - lists the scheduled tasks again just before the installer, and stops with only its new folder removed if a task of
    the runner's name appeared meanwhile;
  - refuses the adopt when any `Runner.Listener.exe`'s command line cannot be read, or its folder is not a drive path,
    since where it runs from is unknown;
  - on an installer timeout, ends the installer's whole process tree with `taskkill /T /F`, and removes what it made only
    once that end is confirmed; otherwise it keeps the folder and task and says so, and it never waits on the run
    unbounded;
  - checks the `.env` paths by each key's last value, as the runner reads it;
  - turns control characters in its adoption log line (the caller's `why`, the answer) into spaces;
  - (w7725) deletes each registration file by handle once that handle shows a plain file in the folder it checked
    (a small C# helper), so a junction or link swapped in stops the delete, and reads each through a handle whose file
    id matches its look;
  - (w7725) stages the installer in a fresh folder for each run, removed after it, and refuses when that folder or
    `<root>\ffu-runners` is a link or labelled Low;
  - (w7725) gives the installer a fixed PATH (System32, PowerShell, Git) followed only by the daemon's PATH folders that
    exist and, with every folder above them (and above a link's target), are no link and neither Low nor Untrusted,
    and reads schtasks output
    that comes as UTF-16;
  - ends a timed-out installer's tree only while it holds the process open and it is still the daemon's child whose
    command line names the staged script, so a reused pid is never ended.

  Needs a portal deploy and the Windows machines' daemon update (docs/machines.md, "Adopting a registered ffu runner").
