- **A format check no longer holds Unity starts back** (w10901, lothsahn). The memory rule for Unity counted every worker's
  `cargo` as a build that may still take 4 GB. One format check of the ffu repo runs about ten `cargo fmt` at once, so
  lothdesktop (64 GB) showed "48 GB for builds and editors still growing" and queued Unity work. `machine/memClaims.ts` now
  leaves out cargo commands that compile nothing (fmt, metadata, tree, fetch and the like). An unknown or hidden command line
  still counts.
