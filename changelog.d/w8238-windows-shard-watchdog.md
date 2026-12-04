- **The Windows test shards' watchdog is 8 min, up from 6** (w8238). Over 436 green shard jobs the test step took p50 198 s,
  p99 285 s and max 337 s, 23 s under the old deadline. A runner that stalled for part of run 47368668319 hit 6 min with only
  its last file left. The whole-suite run keeps 15 min.
