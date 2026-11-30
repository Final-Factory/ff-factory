- **The agents' python, review follow-ups** (w7004 step 6b, w7110 review): after a re-pin on Mac and Linux, the older
  agents' python stays 7 days before an update removes it, so a running agent never loses its python mid-run. The drift
  check reads the daemon's once-per-start decision instead of hashing the Windows copy on every probe.
