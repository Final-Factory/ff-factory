- A Final Factory cell cut-over that stops mid-split now keeps the portal held across a reboot, the nightly restart
  included (w9971): the split leaves a marker on disk that the portal checks before it starts, until a rollback or
  `fffctl start` clears it, and `fffctl status` says why the portal is held. A cut-over killed outright (its stop timeout
  or the out-of-memory killer) before any data changed now starts the portal and the watchdog again.
