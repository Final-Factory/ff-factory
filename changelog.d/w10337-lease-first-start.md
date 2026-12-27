- An FFU worker is given a build slot by itself only for its first turn (w10337). One resumed later, for its CI, a merge or a
  report, takes a slot when it builds. On m3 a worker that only waited for its CI was given a slot it never used, and the disk
  space kept for that slot refused new FFU work.
