- **A reconnecting page no longer gets the whole ledger again** (w7720, lothsahn). A page whose ledger is too long for a
  hash per request (4.27 MB of the 4.5 MB first state on 2026-12-02) now sends the hashes of 256 buckets of it and an
  order hash (`workb` in `parts`, shared/pageParts.ts); the server resends only the requests of the buckets that changed,
  and no list of ids when the order is the same. An unchanged 7,700-request ledger now costs a reconnect under 1 KB of
  work part, one changed request about 24 KB (its bucket, 42 requests), measured on a synthetic 4.46 MB ledger. The
  `page socket open` line's `<n> of <m> requests changed` shows it (docs/portal-logs.md). Older open pages keep the old behaviour until they reload. Tests: `pageParts.test.ts`.
