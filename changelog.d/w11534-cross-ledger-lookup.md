- **A request that waits on a request of the other ledger keeps waiting when that ledger cannot be read** (w11534, lothsahn).
  Since Final Factory moved to its own cell (H4, w8946), the portal's requests and Final Factory's are two ledgers, and nothing
  looked a request up in the other: after the restart of 2026-12-25 22:46Z the portal stalled w11514, w7103 and w8990 as "wNNN
  is not in the ledger". The two ledgers now ask each other every 5 seconds (`server/peerLedger.ts`), and "could not be read"
  is never taken for "no such request": waits, decisions for "when wNNN is done" and heavy-work settings stay as they are,
  `list_work` says the ledger could not be read, and the wrongly stalled requests wait again. Docs: multi-project.md.
