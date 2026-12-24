- **`ff-leftovers` and the hourly clean-up judge cached players and released FFU targets alike, and give the true reason** (w11176,
  lothsahn). Cached players had two rules (the tool kept 2, the pass 8, neither with an age limit on those kept): now one,
  `server/playerCacheRule.ts`: the 3 used last until unused for 72 h, the others for 24 h (60 min when the disk is low), never
  one in use. The daemon's pass starts on warn (it lists what it would take); while it does, the tool lists no cached player as
  DELETE. Filling a player slot from a cached build now counts as a use of it. A released FFU slot's target is KEEP in the tool
  until the pass's own rules take it (7 days idle, the cap, a low disk; w10337). The slot caches' row speaks of APFS on macOS
  only, and a player slot an agent cannot move names the program that holds it, or says that Windows refuses an agent's Low
  integrity, instead of "a running player may hold its files". Way back: daemon.json `playerCacheMode` "warn" or "off".
