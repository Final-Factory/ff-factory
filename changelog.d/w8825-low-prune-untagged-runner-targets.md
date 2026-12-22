- **The low-disk prune can see the FFU CI runners' build folders, switched per machine** (w8825, part of w8741). No real
  runner's cargo target has cargo's CACHEDIR.TAG (CI's `mkdir -p target` after a `cargo clean`; read on biscuit and
  LothDesktop, 2026-12-07), so the low prune of w8507 skipped every one and a low pass above the critical line freed nothing
  from an idle runner. In a low pass a target known only by cargo's `.rustc_info.json` now goes by daemon.json
  `runnerTargetMode` (`machine_update runner_target_cap`): `off` (the default) skips it as before, `warn` lists what the
  prune would take, `on` prunes its stale units. A tagged target is pruned as before; a runner running a job is never
  touched; a critical pass is unchanged. Docs: self-recovery.md. Tests: w6291RunnerTargetSweep.
