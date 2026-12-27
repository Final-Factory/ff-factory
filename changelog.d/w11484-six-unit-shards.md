- CI: the Linux unit tests run in six shards, not five ("Unit tests (Linux, 1/6)" to "6/6"). The five jobs had grown to
  6-10 min each, and shard 3 crossed its 10 min watchdog twice with no test failing (w11484).
