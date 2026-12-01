- **Baseline runner: live test of the way back on LothDesktop** (w7327). `deploy/baseline-runner.conf` appends
  `machine lothdesktop off`, the recovery route, to check that LothDesktop's enforce runner reads it within the hour and
  fetches no code. A later commit removes the line again.
