- **The ledger clean-up no longer closes a request on a pull request made for another ledger's request with the same number**
  (w11742): the main portal and Final Factory's own portal both used some request numbers before w11590, and both read both
  repos' PRs, so Final Factory's w11540 (held, never started) was closed as done on Final-Factory/ff-factory#2912, made for the
  main portal's w11540. For a number both used, a PR that only names it now counts in its own ledger alone (this app's PRs: the
  main portal's), unless the request's own worker opened it; wrong links already stored are dropped (`otherLedgers`,
  `server/ledgerSweep.ts`).
