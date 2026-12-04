- **The Linux read log names a short program right on a busy machine** (w8178). The helper took a process's program from
  `/proc/<pid>/exe` when it handled the process's fork and exec, after each batch of opens; a short `cat` already gone by
  then was reported under its parent shell (`dash`), which made "Read log as root (Linux)" flaky. It now takes the program
  from the exec's own open (`FAN_OPEN_EXEC`), which comes before the program's opens; a script is named, not its
  interpreter. A root test forces the late handling (`--late-ms`).
