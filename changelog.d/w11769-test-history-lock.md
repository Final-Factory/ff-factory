- **The open pull request limit's readings no longer fail with "database is locked"** (w11769, lothsahn). The count, the
  readings and the adjusting state are written once the test history's writer thread is done, as the other small writes
  are: against its lock each could fail and hold the portal for up to 5 seconds. The daily gate tuning's writes wait too.
