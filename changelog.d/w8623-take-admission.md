- **A take waits while the disk is short and another worker is building** (w8623, lothsahn). m3's disk fell to 10 GB
  free (the critical line) because three FFU workers held slot1..slot3 at once, each costing 11-24 GB of build output; only a
  new slot had a free-disk check. `ffu-slot take` of any slot now waits (`NoFreeSlot`, so `take --wait` keeps its place in line)
  when under 35 GB is free (`FFU_TAKE_MIN_FREE_GB`: the 15 GB warning line plus 20 GB) and another worker is building in another
  slot (a process uses it, or its running holder wrote there within 25 min), before the slot is touched. A stopped, finished or
  idle holder holds up nobody; a worker's own slots, one given back to it, and a take while nobody else builds are never held
  up. daemon.json `ffuTakeAdmissionMode` (`warn` by default: takes, then says it would have waited and logs a JSON line to
  `ffu-sandboxes/take-admission.log`; `on` waits; `off`), also written to `<root>/ffu-take-admission.json` so a flip reaches
  running agents. `ops_worker machine_update` takes `ffu_take_admission` (and `worker.ts update --ffu-take-admission`,
  install.sh, install.ps1 `-FfuTakeAdmission` and the link route), `ffu_take_admission: "warn"` being the way back. Docs:
  ffu-sandboxes.md. Tests: `w8623TakeAdmission.test.ts`, opsWorker, linkJob, worker-install.
