- **Baseline runner enforce is on at main for BEAST** (w7327), after a clean day of enforce on LothDesktop (25 hourly runs,
  each "nothing needed"). `deploy/baseline-runner.conf` gains `machine beast enforce`; BEAST enforces once its own
  `runner.conf` also says `mode=enforce` (an administrator step). The way back is the same: a commit appending `machine beast
  off`, read within the hour before any fetch.
