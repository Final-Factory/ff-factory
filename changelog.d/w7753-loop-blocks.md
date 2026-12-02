- **Fewer portal stalls from placement work outside a pass** (w7753). Four changes, each measured on
  `scripts/bench-loop-blocks.ts` (977 sessions, 6400 requests):
  - places() outside a placement pass now runs as a pass of its own: 217 ms → 9 ms.
  - workOver reads the requests-by-worker index everywhere, not the whole ledger per worker: every placed worker 57 ms → 0.3 ms.
  - The minute's bench priorities index the ledger once per change, not once per machine, and read each worker's own
    requests for servedBy: 46 ms → 2.4 ms.
  - The blocker watch yields every 25 ms while it clears gates (50 resumes in one tick were a 2.8 s block at 16:41Z on
    2026-12-02).
  Needs a portal deploy.
