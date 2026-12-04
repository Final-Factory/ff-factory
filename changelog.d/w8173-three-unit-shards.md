- **The Linux unit tests run in three shards** (w8173). Each of the two shards had grown to 7-9.8 minutes, and a slow
  runner crossed the 10-minute watchdog with no test failing ("Unit tests (Linux, 1/2)" or "2/2", exit 124). Now
  "Unit tests (Linux, 1/3)", "2/3" and "3/3". The watchdog's list of running tests no longer names every file that has
  ended, and when the runner is past its last file it says so: a run cut off there was slow, not hung.
