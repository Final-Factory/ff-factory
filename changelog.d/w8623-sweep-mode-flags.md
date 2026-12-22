- **The three warn-mode delete rules get machine_update switches** (w8623, lothsahn: "We should not have to constantly
  dispatch cleanup workers. It should be automatic"). `ops_worker machine_update` takes `ffu_take_sweep`, `ffu_first_sweep`
  and `dead_slot_cache` (`off`, `warn` or `on`), and so do `worker.ts update` (`--ffu-take-sweep` etc.), install.sh and
  install.ps1 (`-FfuTakeSweep` etc.) and the link route. Each writes daemon.json's `ffuTakeSweepMode`, `ffuFirstSweepMode` or
  `deadSlotCacheMode`; leaving the flag out keeps the value daemon.json has. Nothing changes a default: every rule stays at
  `warn` until its enforce step is approved, and `off` is the tested way back for each one. Docs: ffu-sandboxes.md,
  worker-root.md. Tests: opsWorker, linkJob, worker-install, w7007MachineUpdateSwitches.
