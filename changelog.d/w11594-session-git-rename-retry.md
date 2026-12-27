- **A worker's own Git on Windows no longer gives up when Windows refuses one folder rename** (w11594). The rename of the
  finished folder is tried 5 times over 2.5 seconds. If it is still refused, the worker runs the shared Git as before, and the
  daemon logs which workers' processes held the folder, where that can be read. The leftover `.part` folder is removed by the
  clean-up pass once the worker is closed.
