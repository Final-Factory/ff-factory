- **docs/worker-fence.md: git started from PowerShell or cmd is listed in "The gap left"** (w7344): measured live on
  LothDesktop with workerSsh refuse, git.exe's launcher puts Git's `/usr/bin` first, so with GIT_SSH_COMMAND removed git
  runs Git Bash's ssh rather than the refusing one. Under isolation that ssh reads only the worker's own home, and the read
  log showed no reads of the person's `.ssh` (measured). The doc had called this case covered.
