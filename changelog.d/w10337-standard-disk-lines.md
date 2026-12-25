- **Every computer uses the standard 15 / 10 GB disk lines until the portal sends its own** (w10337, lothsahn: "everything needs to be
  standard across all machines"): an old line in a computer's daemon.json (m3: 50 GB) no longer counts after a daemon restart, when it
  made the clean-up aim at 64 GB free in place of 30. A computer that must differ has its line in the portal (`add_machine`
  `disk_warn_gb`).
