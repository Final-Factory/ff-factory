- **The update lock's last review notes** (w7198, from w7195's review of #1749). A lock file that cannot be read for a
  moment (an antivirus scan) is judged by the last holder read from it, so enforce never goes past an updater that still
  runs on one failed read. A crashed breaker's `.break` guard that cannot be removed is gone past after the 15 min wait
  with a warning naming it, not refused as if a live updater held the lock. The ssh deploy's wait for the holder's answer
  has a hard cap (40 min) that lines never restart, and empty lines restart nothing. Tests:
  `scripts/worker/updateLock.test.ts`, `server/updateLockRemote.test.ts`.
