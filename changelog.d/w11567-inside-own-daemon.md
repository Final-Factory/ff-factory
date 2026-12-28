- **A light project moved into the shared daemon keeps working when a computer goes back to older code** (w11567, step 4): its mark in
  `children.json` can say that its own daemon may do the work, so a release that cannot run it inside starts that daemon instead of
  leaving the project idle. Nothing writes the mark yet.
