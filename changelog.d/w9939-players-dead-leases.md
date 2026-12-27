- **The players broker removes dead player leases, and a reused pid no longer holds a slot for days** (w9939, lothsahn;
  found in w9938). A local lease whose pid is gone, or now names a process started after the lease, is removed when the
  broker reads the slot and by a sweep of every slot every 15 minutes. A lease whose pid's start time cannot be read no
  longer counts when the pid answers only EPERM or the lease is over 24 h old: lothdesktop/slot2-0 held 55 dead leases, and
  one whose pid Windows had given a protected process refused every install with 409. Another computer's lease is never
  judged or removed. Tests: `playersBroker.test.ts` (w9939).
