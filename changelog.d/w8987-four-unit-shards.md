- CI: the Linux unit tests run in four shards, not three ("Unit tests (Linux, 1/4)" to "4/4"). The three had grown to
  6-9.4 min each against their 10 min watchdog, and a slow runner took shard 2 past it with no test failing (w8987).
