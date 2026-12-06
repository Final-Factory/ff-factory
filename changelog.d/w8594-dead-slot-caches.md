- **The daemon now finds dead slot caches by itself** (w8594; lothsahn: "why did they not get cleaned up by the daemon
  automatically?"). A light folder stays listed and its id is reused, so the gone rule (w8088) never took its
  `cache/slots/agentN` folder, and `ff-leftovers` rated everything under `cache` KEEP. On 2026-12-06 w8581 removed 18 of them
  by hand on LothDesktop, about 19 GB of V:. A light folder's cache, or a just-gone light folder's, untouched for 2 h with no worker
  running or waited for in that sandbox, is now dead. Under daemon.json `deadSlotCacheMode` `"warn"` (the default) it is
  logged once with its size and shown in `ff-leftovers` as a KEEP row that says it is dead. `"on"` makes the daemon remove it
  (merged back into the seeds first). `"off"` is the way back. Game sandboxes' warm caches are never judged. Takes effect at the daemon's next start
  (docs/worker-root.md, "Dead slot caches").
