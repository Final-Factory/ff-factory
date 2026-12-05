- Slot caches (w8448): the daily refresh of a sandbox's cache clone keeps a clone in use as it was, says what holds it, and no
  longer reports it as a failure "tried again in 60 min" (BEAST, 2026-12-05 10:33Z: Windows refused the rename of agent11's
  cargo clone with EPERM; the refresh in fact came back only the next day, as it still does). A clone a process runs from is
  not copied over at all. On Windows a rename refused with EPERM or EBUSY drops the fresh copy, keeps the old clone and names
  the processes found by their program and by the open-handle finder (below Medium integrity, the Low workers), or says what
  was looked at and that nothing was found. EACCES, and on macOS and Linux EPERM too, stay failures.
