- **The auto-compaction tests no longer fail when the CI runner's disk stalls** (w10436, lothsahn). In run 51311317675 the
  test's 4 s wait counted time in which its process could not run, and gave up on the first look after the stall, before the
  compaction that was due got its turn. The wait (`server/testWait.ts`) now counts only time the process was running; a
  compaction that never comes still fails after 4 s. The compaction itself was not at fault and is unchanged.
