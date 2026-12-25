- Daemon start (w11127): new GitHub App tokens are written to the machine's and every run's file on a thread, not on the
  daemon's event loop, and so are the file reads of Windows' helper check. On BEAST's full disk each could hold it for several
  seconds. A run that starts meanwhile gets the new tokens.
