- **The Linux read log names a short program right on a busy machine** (w8178). The helper took a process's program only
  from `/proc/<pid>/exe` when it handled the process's fork and exec, after each batch of opens; a short `cat` already gone
  by then was reported under its parent shell (`dash`), which made "Read log as root (Linux)" flaky. A living process is
  still named by `/proc` (a script by its interpreter, a program on FUSE or a memfd by its own path); one gone before its
  exec was handled is named by the exec's own open (`FAN_OPEN_EXEC`, which comes before the program's opens), never by the
  ELF loader's. A root test forces the late handling (`--late-ms`).
