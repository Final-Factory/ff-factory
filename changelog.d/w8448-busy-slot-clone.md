- Slot caches (w8448): the daily refresh of a sandbox's cache clone leaves a clone in use as it was instead of failing on it.
  A clone that a process runs from (its executable or working folder inside it) is not copied over at all, and a rename the OS
  refuses (EPERM, EBUSY or EACCES: on Windows, any open file in the folder) drops the fresh copy and keeps the old clone. The
  line names the processes found, or says none runs from it (antivirus, an indexer), and the clone is tried again at the next
  daily refresh, not reported as a failure "tried again in 60 min" (BEAST, 2026-12-05 10:33Z: agent11's cargo clone).
