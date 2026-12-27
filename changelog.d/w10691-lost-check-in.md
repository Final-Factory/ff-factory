- **A stopped worker's check-in is no longer lost when its agent host is ended** (w10691, lothsahn). On 2026-12-23 a
  worker's 15-minute check-in on beast went out to a new agent host, which the daemon ended two seconds later: a slow
  check on the old host finished after the switch, and its answer ("gone") was applied to the new one. The daemon now drops
  an answer about a host that has been replaced. The portal also keeps every message that starts a turn
  (`data/unreported-sends.json`, over its own restarts) until the worker's transcript shows it. One that was lost is sent
  again, itself and up to three times; after that its requests say so, and a check-in goes the lost check-in's way
  (w6768). A start refused for something that passes by itself (the old host still stopping) waits in the send queue.
- **Two wrong states on the Work page** (w10691, lothsahn). A merged request with a step left, whose worker is stopped with
  no check-in or wait to bring it back, shows Stalled after ten minutes, not "Merged, follow-up pending". A worker's CI wait
  or CI hold on a pull request that several of its requests share shows on all of them, not only the one that recorded it.
- When a worker waits on one of its requests (its CI, say), its other requests show that wait too instead of Stalled, and nobody is told that work behind them may wait forever.
