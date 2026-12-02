- **The daemon can take and release ffu slots for its workers** (w5616, the first stage of lothsahn's "Lease one ffu slot to
  an FFU worker when it starts, writable by that worker only"). New daemon.json setting `ffuSlotLease` (`off` by default;
  machine_update `ffu_slot_lease`, install `--ffu-slot-lease` / `-FfuSlotLease`). With it on, a sandbox worker's `ffu-slot
  take`, `release` and `sweep` are run by the daemon for the session its token names (`ffu/slot`), so only the daemon writes
  the shared ffu clone, `slots.json` and the lock; each slot builds with its own CARGO_HOME (`ffu-sandboxes/slot<N>/cargo`),
  seeded from the machine's. A daemon that cannot be reached, or has the lease off, leaves the command to the worker as
  before. Needs a daemon update. docs/ffu-sandboxes.md "The lease".
