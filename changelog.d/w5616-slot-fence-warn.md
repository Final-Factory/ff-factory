- **`machine_update slot_fence`** (w5616, stage 3 of w5544): `ops_worker machine_update slot_fence off|warn|on` sets daemon.json
  `slotFence` remotely, over the daemon link or the installer (`--slot-fence`, `-SlotFence`), like `shared_lock`; any OS
  writes it, and it takes effect on macOS and Linux only. `warn` logs each change in the root folders the per-slot fence would
  close to every sandbox worker (whoever made it) and refuses nothing; `on` is the enforcing fence, not built yet (the daemon runs it as `warn`); `off` is
  the default and the way back.
