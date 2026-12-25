- **The clean-up reaches every closed worker's clone, whatever the number of daemon restarts** (lothsahn's w11194): what a pass said
  of each clone, and when each had its turn, is kept in `closed-clone-judged.json` in the daemon's folder. The clone that waited
  longest goes first and every pass judges at least one, so with N clones due each is judged within N passes; one that did not change
  since is passed over for six hours. Nothing is deleted on a kept verdict: all is checked again right before. An empty folder the
  daemon may not list (Python tests leave such in Windows temp folders) is removed once an hour old; before, one such folder held
  back every folder with a repository. One that holds something still does, and the log names it. Each pass logs one line with its counts.
