- **A computer cleans up before it has to refuse FFU work for disk space** (w10337, lothsahn: "We should not have to constantly
  dispatch cleanup workers. It should be automatic"). FFU work needs 30 GB free, but the clean-up began at 20 GB, so computers sat between
  the two and refused it for hours. With ffu slots the low-space passes now start under 45 GB, a request refused only for disk
  asks for a pass at once (logged as `disk refusal (w10337)`), and while still under 30 GB a pass ends by taking released slots'
  whole build outputs, oldest first, until the floor is met. That last step is `warn` for now, so it only logs what would go
  (daemon.json `ffuFloorMode`: off, warn, on). Held, busy and just written slots, and those of a worker that can still resume, are never taken. A Unity lock file left by a dead
  editor no longer protects stale caches for good (the same switch). Docs: ffu-sandboxes.md, self-recovery.md.
