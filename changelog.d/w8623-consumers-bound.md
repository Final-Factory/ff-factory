- **A clean-up pass can no longer hang after its last step** (w8623). m3's low-space pass of 2026-12-06 18:06Z stood for
  145 minutes until a daemon restart, and every pass asked for meanwhile answered "already running". The pass itself had
  finished: the runner's "biggest consumers" scan after it walked the home folder and `~/Library` with no deadline, into
  folders macOS guards with a privacy check. Now that scan's folder walks are bounded and the guarded media libraries are
  never opened, the two measurements after a pass ("stale libraries", "consumers") are named in the pass marker, and each is
  dropped after 5 minutes (the summary's `cutShort` says which). Tests: cleanupPassMarker.test.ts.
