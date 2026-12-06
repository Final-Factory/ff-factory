- **The FFU CI runners' build-folder cap gets a machine_update switch, and the daemon reads it** (w8741, part of w8623).
  `ops_worker machine_update runner_target_cap off|warn|on` (and `worker.ts update --runner-target-cap`, install.sh,
  install.ps1 `-RunnerTargetCap`, the link route) writes daemon.json `runnerTargetMode`, the rule ffu-runner-target of
  w6291: an idle runner's cargo target between jobs, its stale units at 48 h, then the 24 GB cap. Before this no daemon read
  that key, so the rule ran `off` everywhere; now the clean-up plans with it and the daemon's start line says it. The default
  stays `off`, a runner running a job is never touched, and `off` is the way back. Between jobs a runner's target also
  counts by cargo's `.rustc_info.json`, since CI's `mkdir -p target` after a `cargo clean` leaves no CACHEDIR.TAG; the
  low-disk prune (w8507) is unchanged. Docs: self-recovery.md. Tests: w6291RunnerTargetSweep, opsWorker, linkJob,
  worker-install, w7007MachineUpdateSwitches.
