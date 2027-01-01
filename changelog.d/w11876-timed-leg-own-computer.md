- **A timed leg runs on the computer it was filed for, and a refused one goes back in the queue** (w11876, lothsahn). A leg
  filed for a busy lothlaptop was started on lothdesktop, whose guard then refused its timed run, and its report was read as
  a wait on a portal deploy, so it sat for hours. The exclusion audit no longer adds big computers to the wait of a leg
  that is not widened; a start is refused wherever the guard would refuse the run; and a refused leg is set Queued for its
  own computer by FF Factory once its worker's turn ends. Widened legs and idle big computers work as before. Docs:
  machines.md.
