- **One FFU build can no longer fill a small disk** (w10337, for lothsahn). On m3 one worker's long command grew its ffu slot from
  15.6 to 34.6 GB and left 3 GB free; no clean-up may touch a target while a build runs in it. Under the critical line the
  daemon now names the cargo compiling into the largest slot target over the 16 GB cap (daemon.json `slotGrowthStopMode`: `warn`,
  the default, logs what it would end; `on` ends it, its finished units kept; `off` stops the check). Below the space an FFU
  worker needs, a slot over the cap is swept of stale units in the first gap between its worker's commands (tried every 30 s, before every 2 min).
