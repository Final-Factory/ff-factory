- **One FFU build can be stopped from filling a small disk** (w10337, for lothsahn). On m3 one worker's long command grew its ffu
  slot from 15.6 to 34.6 GB and left 3 GB free; no clean-up may touch a target while a build runs in it. Under the critical line
  the daemon now names the worker's cargo that compiles into the largest slot target over the 16 GB cap. daemon.json
  `slotGrowthStopMode`: `warn` only logs it; `on`, the default since 2026-12-25, ends it, its finished units kept, and sweeps the slot's stale
  units in the first gap between its worker's commands; `off` stops the check.
- **A build that starts while a sweep deletes its slot's stale units keeps the rest** (w10337). The sweep asked once, before the
  first of what can be tens of thousands of entries; it now asks again every second or so.
