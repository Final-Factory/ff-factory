- **A Windows worker can be stopped from making files beside the ffu slots** (w11592, lothsahn). Fenced workers could make, rename
  and plant names directly in `<root>\ffu-sandboxes`. daemon.json `ffuSlotsLock` is `off`, `warn` (the default) or `on`: `warn` changes
  nothing and reports to the clean-up log what `on` would refuse; `on` closes the folder to workers while they still build, commit
  and push in their slots, checks itself at Low and puts the old label back if that fails. `on` needs `ffuSlotLease`. Where the
  folder is closed, `ffu-slot` waits up to 5 minutes for a restarting daemon. docs/worker-fence.md "The ffu slots' folder".
