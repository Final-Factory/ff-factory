- **A slow disk no longer freezes a daemon in any of its repeating timers** (w11807, lothsahn). In 24 h of Wingman's log on BEAST two
  calls that w11778 had left behind held the daemon: 82 s where the worker fence asked for the real path of the low git copies, and
  8 s where the login watcher asked whether a file exists. Both now run off the event loop, and so do the other file calls that the
  daemon's repeating timers made, plain reads included. The fence's checks are unchanged.
