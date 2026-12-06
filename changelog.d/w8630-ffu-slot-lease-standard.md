- **Each ffu slot now builds with its own cargo home on every machine** (w8630, lothsahn on w8507: "Yes, turn on the fixed
  cargo home per slot."). daemon.json `ffuSlotLease` is in the machine standard as `on` and in the installer's heal, so the
  next install or daemon update turns it on. A slot taken by a worker from another sandbox no longer rebuilds every
  dependency. Cost: each slot keeps its own copy of the cargo home (about 1.1 GB of registry per slot); sccache still hits
  across slots, since a take remaps the slot's cargo home to /cargo (w8433). The way back: `machine_update ffu_slot_lease: off`
  (or an update's `--ffu-slot-lease off`), which later updates keep. docs/ffu-sandboxes.md "The lease".
