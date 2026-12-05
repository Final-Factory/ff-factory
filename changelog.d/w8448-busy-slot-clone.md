- Slot caches (w8448): the daily refresh of a sandbox's cache clone keeps a clone in use as it was, says what holds it, and no
  longer reports it as a failure "tried again in 60 min" (BEAST, 2026-12-05 10:33Z: Windows refused the rename of agent11's
  cargo clone with EPERM; the refresh in fact came back only the next day, as it still does). A clone a process runs from is
  not copied over at all (the process list is read once per refresh). On Windows a rename refused with EPERM, EBUSY or
  EACCES drops the fresh copy, keeps the old clone and names the processes found by their program and by the open-handle
  finder (below Medium integrity, the Low workers), or says what was looked at and found nothing. On macOS and Linux only
  EBUSY means in use; EPERM and EACCES stay failures.
