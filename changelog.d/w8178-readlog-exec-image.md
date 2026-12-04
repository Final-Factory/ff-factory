- **The Linux read log names a short program right on a busy machine** (w8178). The helper took a process's program from
  `/proc/<pid>/exe` when it handled the process's fork and exec, after each batch of opens; a short `cat` already gone by
  then was reported under its parent shell (`dash`), which made "Read log as root (Linux)" flaky. It now takes the program
  from the exec's own open (`FAN_OPEN_EXEC`), which comes before the program's opens, and keeps `/proc` for an exec
  fanotify does not see (FUSE, a memfd). A script run by its `#!` line is named by its own path, not its interpreter; one
  run by `#!/usr/bin/env` is named by what env runs (`python3`). A root test forces the late handling (`--late-ms`).
