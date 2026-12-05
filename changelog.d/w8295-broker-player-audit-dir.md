- **A player the players broker starts writes its determinism reports to its sandbox's own audit folder** (w8295): the
  broker gave it the daemon's machine-wide `FF_DETERMINISM_AUDIT_DIR` (`<root>/cache/determinism-audit`), while the
  sandbox's own shell, and so its audit scripts, read `<root>/cache/slots/<sandbox>/determinism-audit` (slotCacheEnv). Every
  local paired player run of a `run_*_audit.sh` exited 3 with "missing report(s)" unless `FF_AUDIT_DIR` was overridden
  (found in w8288 on LothDesktop slot3). The broker now sets the sandbox's folder (the same `lockEnvFor` the sandbox gets;
  with `sharedLock` off both keep the machine-wide one), so sandboxes no longer share one folder, and the macOS and Linux
  player fence opens that folder for writing.
