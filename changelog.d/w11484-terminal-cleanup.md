- **Each Windows computer now says which leftover terminal windows our CI runners opened** (w11484, lothsahn). A window counts as
  ours only when the windows that appeared together are exactly as many as the programs a runner started after a cancelled
  step; every other window is left alone. It only writes to the daemon's log for now (`terminalWindowsMode: "log"`): closing
  them comes once that log was read on LothLaptop.
