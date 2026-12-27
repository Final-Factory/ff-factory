- **`ff-leftovers` keeps a sandbox's newest 2 cached builds, as the daemon's clean-up does, and lists no empty incremental cache** (w11176,
  lothsahn). On LothLaptop (w11372) it said DELETE for a `Builds/cache` with one build (2.0 GB) that no pass ever takes, and for four empty
  `target/debug/incremental` folders. Each build in `Builds/cache` and `.nightly-builds/cache` is now judged by itself: beyond the newest 2 and
  untouched for 6 h. The daemon's own pass is unchanged.
