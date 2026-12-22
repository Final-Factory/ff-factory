- **The first step of a clean-up pass can sweep held ffu slots' stale units** (w8522, lothsahn). daemon.json
  `ffuFirstSweepMode` (`warn` by default, `on`, `off`) adds a second part to the first step, planned after the released targets are removed, with the
  later step's verdicts for slots the first part does not take whole: the stale-unit sweep, the incremental trim and the narrowed windows over `ffuSlotTargetCapGB`. A slot a build or a
  program runs in is kept and goes to the busy re-check. `warn` only logs `clean-up: ffu slots first (w8522): N slot item(s)
  listed, none removed`, `off` skips the part. Why: on m3 on 2026-12-05, daemon updates cut off three passes in a row before the cap step, while every
  slot was held, and the disk fell from 30 to 10 GB free (w8520). Docs: ffu-sandboxes.md. Tests: `ffuSlots.test.ts` (w8522).
