- **Auto-dispatch no longer freezes the portal while it looks at the queue** (w10772): when room freed, the portal assessed every
  Queued request in one go and worked placement out afresh for each (160 requests held the main thread for 6.1 s on 2026-12-23).
  The pass now works in slices of 50 ms and gives the event loop back in between, shares one placement result within a slice, and
  leaves 250 ms after each start. Nothing is kept past a slice or a start, so a worker, slot, hold or machine that changes is
  read by the next request. Which requests start, where, and in what order is unchanged. `scripts/bench-loop-blocks.ts
  --adRounds` measures the pass.
