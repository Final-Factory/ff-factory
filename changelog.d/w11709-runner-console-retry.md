- **A cancelled CI job keeps its hidden console on a busy Windows computer too** (w11709, lothsahn). The library that takes it
  back (w11484) tried once, and Windows refuses that for a moment when several programs start at once: 17 of 222 tries with 4
  at once and 47 of 265 with 16 (measured). It tries again for a few seconds now, 458 of 458 came back, which also ends a
  flaky test. Docs: self-recovery.md.
