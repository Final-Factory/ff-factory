- **Each ffu slot now builds with its own cargo home on every machine** (w8630, lothsahn on w8507: "Yes, turn on the fixed
  cargo home per slot."). daemon.json `ffuSlotLease` is in the machine standard as `on` and in the installer's heal, so the
  next install or daemon update turns it on. A slot taken by a worker from another sandbox no longer rebuilds every
  dependency. Cost: sccache no longer hits registry crates across slots. The way back: `machine_update ffu_slot_lease: off`
  (or install `--ffu-slot-lease off`), which later updates keep. docs/ffu-sandboxes.md "The lease".
