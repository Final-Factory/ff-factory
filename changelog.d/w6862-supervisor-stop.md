- **An unload or update on Windows no longer leaves a supervisor behind to start the daemon again** (w6862). On a PC or runner
  with UAC off the supervisor (`run-daemon.ps1`) runs High, and an update or unload job over the link runs at Medium (w6662):
  Stop-FFDaemon could neither read the supervisor's command line nor end it, so a supervisor that was not the task's current
  instance kept running and, after its back-off, started a daemon again, beside the next one or after an unload. The Worker
  update e2e job (windows-latest) failed that way intermittently (run 46196699062: three supervisors outlived an unload over
  the link, two started daemons 40 s later, and the unload went unanswered). Stop-FFDaemon now also writes a fresh id into
  `logs\supervisor-stop.json`, after its kill loop so a WMI hang before it leaves the old daemon up, and waits up to 25 s; each supervisor ends, with its daemon, at its next step once the id is not
  the one it read at its own start, so one started afterwards runs on. Takes effect at each machine's next update that rewrites
  `run-daemon.ps1`. Tests: `supervisorWin.test.ts`. Docs: machines.md.
