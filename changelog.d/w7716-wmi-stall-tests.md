- **The test watchdog ends a hung run within 20 s of its deadline, even when Windows' WMI does not answer** (w7716). Its
  process list (Get-CimInstance Win32_Process) and taskkill now run asynchronously: the list gets 10 s, and past 20 s the
  run is ended and the watchdog exits 124 anyway. Before, it waited up to 60 s on each. A stall like this, on a loaded
  windows-latest runner (run 46894100435), made `scripts/test-watchdog.test.ts` and `machine/playersBroker.test.ts` fail
  together. The players broker's start-time query now throws when it times out, and the daemon's log says so (at most
  every 10 minutes). Every lease still counts then, as before.
