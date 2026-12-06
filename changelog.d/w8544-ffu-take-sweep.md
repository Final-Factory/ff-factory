- **A slot's stale cargo units go when it changes hands** (w8544, part of w8522, lothsahn). `ffu-slot take` sweeps the last
  holder's units (the released 1 h window, plus an idle `debug/incremental`) right after it claims a slot from someone else,
  before the new holder builds; a slot a build or a program runs in is kept whole. daemon.json `ffuTakeSweepMode` (`warn` by
  default, `on`, `off`); one line per take in `ffu-sandboxes/take-sweep.log` with the bytes it would take or took and the plan
  time. Why: m3's clean-up passes find every slot busy, and its 02:49Z pass on 2026-12-06 planned nothing while about 10 GB of
  older-hash units sat in the slots. Docs: ffu-sandboxes.md. Tests: `ffuSlotTakeSweep.test.ts`.
