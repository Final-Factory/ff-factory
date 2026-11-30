- The read log on Linux (w7025): a root helper (`ffw-readlog.service`, fanotify and the proc connector, warn only)
  records what workers open outside the work folder and the Linux allowlist, the same as on Windows (w6599). An
  install or update run at a terminal adds the unit in its sudo step; an unattended update never runs sudo and reports
  `readLogUnit missing` instead. Only the daemon's own unit may use the socket, which is checked by peer credentials;
  the off switch is still daemon.json `readLog: off`.
