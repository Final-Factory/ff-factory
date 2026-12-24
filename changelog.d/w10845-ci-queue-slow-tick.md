- **A slow first tick after a restart no longer drops the CI queue** (w10845, lothsahn). After the deploy of 2026-12-24
  02:24Z the portal read every CI wait one at a time for 9.5 min; by then the queue's own look was over 10 min old, so it
  counted as dead and 62 held-back ffu pull requests were cleared as "cancelled, not failed" and their workers woken. The
  queue now fails open only when its looks have failed for an hour with no good one between (it was 10 min by the clock),
  whatever a tick takes. The first look after a start also puts back any wait the ledger last read as held back that the
  saved queue has lost, and held-back waits are read at most a fifteenth per look. Docs: orchestrators.md.
