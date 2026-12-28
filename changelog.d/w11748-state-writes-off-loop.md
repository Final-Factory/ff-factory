- **The daemon's own state files are written off the main thread** (w11748, lothsahn). Each write asks anew whether a link or a
  junction is in the way, and that is a few `realpath`s in a row. On BEAST, its disk busy, one of them held the main daemon
  for 19.5 s while it kept the CI runner plan. The CI runner plan, the load gate, the units', listeners' and runners' heal
  states and the count of looks for abandoned git now go through the file-check thread, in the order they are asked for. The
  same check is made there at every write, so what was refused stays refused. A suspend or a restart still waits until the
  file that says so is written, and a daemon that is about to exit waits up to ten seconds for writes under way.
