- **CI's unit-test shards are even** (w11543): the Linux unit tests are dealt out by how long each file takes
  (`scripts/test-shards.ts`, `.github/unit-test-times.json`) instead of in turn, so one shard no longer gets 1.5 times
  another's work and crosses the 10-minute watchdog with no test failing. The coverage job fails if any test file ran in
  no shard. Two slow test files no longer wait for real timers or lint every script again.
