- **A clean-up pass trims an idle ffu slot's cargo target instead of deleting it whole** (w8942, lothsahn: "File the m3 ffu
  target trim fix now"). Above the critical line a low pass, its first step included, now sweeps a released slot's stale
  units (the window narrowing only until the target fits `ffuSlotTargetCapGB`, 16 GB) and takes its idle
  `debug/incremental`; the rest stays warm. A target still over the cap after that goes whole unless it is the machine's most
  recently written slot target, which is kept (one warm target per machine). Below the critical line, and once a target is
  untouched `ffuSlotIdleDays`, it goes whole as before. Why: on m3 every low pass took a released target whole (15.0, 12.8
  and 9.7 GB on 2026-12-07), so each next take built cold and wrote 12 to 22 GB within the hour (w8725); the graph sweep of
  m3's slot2 (15.7 GB) kept a 13.7 GB live set. daemon.json `ffuSlotLowMode: "whole"` switches back at the next daemon
  start. Docs: ffu-sandboxes.md. Tests: `ffuSlots.test.ts`.
