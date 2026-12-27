- **A folder the daemon may not open no longer keeps throwaway test repositories in closed workers' temp folders** (w11265).
  LothDesktop had 550 such folders, and one was enough to stop them all. The repositories are moved out all the same, which can be
  undone; what was moved is still deleted only once every folder could be looked at. `docs/self-recovery.md`.
