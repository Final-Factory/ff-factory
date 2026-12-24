- **The waiting counts on the tab bar no longer hold the portal for a second or two** (w11141): what each request waits on
  looks up its workers' other requests, and each card its workers, in an index, not in the whole ledger and every session.
  The counts are the same, and nothing is kept longer than before.
