- **A daemon start on a machine at full CPU is waited for, not restarted** (w7646, lothsahn: "Please increase the timeout on
  a worker start so that a busy CPU doesn't cause this condition in the future"). On LothDesktop (2026-12-02, CPU at 100%
  under two CI runners) the slot Claude home step took 26 minutes, six slots hit the 120 s limit, and update job 7ac07d88
  restarted the daemon three times, then put app.old back. One slot's step now has 15 minutes; the daemon logs a line as each
  slot starts and ends; the installer's update and the link job's put-back wait up to 40 minutes for a daemon whose log grows
  and never restart it (one whose log is still for 5 minutes is restarted once); a settings-only update swaps no code; the
  tools job has 90 minutes and the portal waits longer than each job. Every OS. The slot step itself moving off the start
  (after connect and the tray) comes in a second PR. Tests: `linkJob.test.ts`, `machineRollout.test.ts`.
