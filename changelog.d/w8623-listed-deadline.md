- **The clean-up's `listed` step can no longer hold a pass for hours** (w8623). On m3 on 2026-12-06 it ran 133 min and
  25 min, each until a daemon restart cut the pass off, and every later pass waited behind it. Each listed path's size
  walk now has 60 s and the step has 5 min. The guarded macOS media libraries are never opened. A path not measured in
  time is listed with 0 bytes and the reason why. The step runs after `ownRemove`, so own's removals no longer wait for
  it. Only measuring changed: nothing new is deleted. Docs: self-recovery.md. Tests: homeWalk.test.ts.
