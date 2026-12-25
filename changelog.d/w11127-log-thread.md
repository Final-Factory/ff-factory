- **The daemon writes its log from a thread** (w11127, lothsahn). On BEAST's full disk one log line held the daemon's main
  loop for 6.0 s two minutes after a restart. Lines now go to a small thread as they are logged, so a frozen or ended
  daemon loses none. `FF_LOG_THREAD=off` (daemon.json `env`) writes them on the main loop again.
