- **The worker-update CI job's link test no longer waits 10 minutes per leg for a daemon built to fail** (w8201). Its
  update to C, a daemon that exits at its start, sat through the update's w7646 wait (5 min of a quiet log, a restart, 5 min
  more) on both legs, about 7.5 of each leg's 11 minutes, and pushed the Windows job to its 30-minute limit. A test install
  (isTestInstall) may now shorten that wait with daemon.json's `testUpdateQuietMs`, which link-e2e sets to 1 minute; every
  other root keeps the 5-minute wait whatever its daemon.json says (`updateWaitFor`). Tests: `updateWait.test.ts`.
