- **A pool setting change releases the holds on the old pool** (w8685, lothsahn: "Move my work to my own pool now", then
  "Restart the usage limit blocked workers on my pool"). A worker held on a Claude pool at its limit leaves its request
  Blocked on that pool's token, and nothing looked again when its person's pool setting changed: on 2026-12-06 lothsahn's
  requests stayed Blocked on ben's weekly limit after he moved to his own pool. Now a change clears each such blocker when
  the new pool has room (the worker resumes and starts there, no message needed) or points it at the new pool when that is
  held too. At a portal start the same look runs once for earlier switches and starts nothing: the blocker is cleared, a
  stopped worker stays stopped, its parked message waits for its next one, and the dispatcher is told the list. Also: a
  request left undecided is offered to the dispatcher again every 15 minutes, not once (w2217). Docs: vault.md ("A changed
  setting releases the old pool's holds at once"), orchestrators.md. Tests: `orchestratorsPoolSwitch.test.ts`,
  `orchestratorsLegs.test.ts`.
