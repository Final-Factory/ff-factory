- **A reconnecting page no longer gets the whole ledger again** (w7720, lothsahn). A page whose ledger is too long for a
  hash per request (4.27 MB of the 4.5 MB first state on 2026-12-02) now sends the hashes of 256 buckets of it and an
  order hash (`workb` in `parts`, shared/pageParts.ts). The server resends only the requests of the buckets that changed,
  and no list of ids when the page holds the same requests in the server's order (newest change first, whatever order the
  page's live events left them in). Measured on a synthetic 7,700-request, 4.76 MB ledger: an unchanged ledger costs a
  reconnect 47 bytes of work part, also after the page took live events; one request changed while the page was away
  costs about 75 KB (its bucket and the list of ids, since the change moved it first). The `page socket open` line's
  `<n> of <m> requests changed` shows it (docs/portal-logs.md). Pages loaded before the deploy keep the old behaviour
  until they reload. Tests: `pageParts.test.ts`.
