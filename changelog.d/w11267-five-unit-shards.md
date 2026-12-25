- CI: the Linux unit tests run in five shards, not four ("Unit tests (Linux, 1/5)" to "5/5"). The four jobs had grown to
  6-10 min each, and shard 2 crossed its 10 min watchdog with no test failing (w11267).
