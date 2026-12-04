- **The worker-update CI job's link test waits 30 s, not 5 min, for a daemon built to fail** (w8201). Its update to C, a
  daemon that exits at its start, is restarted once the install's own wait gives up and then sat through the update's w7646
  quiet window (5 min) before its job put B back, on both legs: about 7 of each leg's 11 minutes, with the Windows job at
  its 30-minute limit. A test install (isTestInstall) may now shorten that window with daemon.json's `testUpdateQuietMs`
  (a number, at least 10 s), which link-e2e sets to 30 s and checks survives the update to B; every other root keeps the
  5-minute window whatever its daemon.json says (`updateWaitFor`). Tests: `updateWait.test.ts`.
