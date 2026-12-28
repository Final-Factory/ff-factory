- The main portal can delete its own copy of an upload, attachment or review file when Final Factory's portal has the same one, off until
  `retention.deleteCopies` is `true` (w11647). Right before each file both portals read theirs in full and compare; the hourly cap is shared
  with the 30-day rule, old links open the other copy, and each deletion is logged with what is needed to bring it back. See
  [docs/retention.md](docs/retention.md).
