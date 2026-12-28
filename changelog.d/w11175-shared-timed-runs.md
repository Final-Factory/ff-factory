- **Old timed runs are cleaned up on a computer that also runs a project's own daemon** (w11175, lothsahn): the clean-up passed
  over `timing/runs` without a word wherever a full-profile project daemon shares the worker root (LothLaptop kept 25 old
  entries, about 0.57 GB, w11791). The main daemon, the only one that cleans that root, now judges the folder while neither
  daemon plays a timed run: the project's daemon says so in its shared-root facts, and a timing ticket in the computer's bench
  queue counts as well. Until it has said so, or when its word is old, the runs stay. A folder left alone is named in the
  pass with the reason. A run whose results the portal does not say it holds is still kept and listed. `smallLeavingsMode`
  `warn` or `off` is the way back. Needs a daemon update.
