- **The w5987 late-check test waits for downloadBundle's own count, not the part's size on disk** (w6967): a write lands on
  disk before Node handles its completion and counts the bytes, so the drive could block the loop in that gap and the late
  check reported the count before (`[1000, 2000, 2000, 4000]` on CI). `downloadBundle` takes a test-only `counted` hook,
  called after each chunk is written and counted; nothing else in it changed.
