- **One FFU build can no longer fill a small disk: the rule is on by default** (w10337, lothsahn). With under 10 GB free, the
  daemon ends the worker's cargo that compiles into the largest ffu slot over the 16 GB cap, one a minute; it deletes nothing
  itself, and the finished units stay. A person's build, a test run and a slot within the cap are left alone. Way back:
  daemon.json `slotGrowthStopMode` `warn` (only logs) or `off`.
- **The two-minute re-check of a busy ffu slot leaves a timed run alone**, as a clean-up pass does (w10337).
