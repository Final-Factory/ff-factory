- **Baseline runner enforce is on at main for BEAST** (w7327), after a clean day of enforce on LothDesktop (25 hourly runs,
  each "nothing needed"). `deploy/baseline-runner.conf` gains `machine beast enforce`. BEAST has no runner yet (its
  2026-12-01 admin prompt was declined): the elevated add step places it in warn, a run reads back `machine=beast` and
  `effective=warn`, and only then does an administrator set `mode=enforce` in its `runner.conf`. The way back is the same:
  a commit appending `machine beast off`, read within the hour before any fetch.
