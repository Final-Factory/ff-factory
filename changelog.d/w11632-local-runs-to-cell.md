- **Workers' local test runs reach Final Factory's test history again, with their worker and request** (w11632): since the
  split of 2026-12-25 some of them went to the hub, which does not know Final Factory's workers. Only the cell's daemon
  sends them now, the hub passes on any it still gets, and the runs it kept since the split move to the cell once. A run
  the portal cannot store is no longer lost: its daemon keeps the file and sends it again.
