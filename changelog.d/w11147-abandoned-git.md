- **Git helpers that nothing waits for any more are ended on every worker** (w11147): `FF_ABANDONED_GIT=off|log|end`, default
  `end`; `log` only writes what it would end. By default each daemon only logs for its first day of looks (288, 5 minutes apart). What a cut-off fetch left on the disk is only named, with `end` too, unless
  `FF_ABANDONED_GIT_FILES=delete`. A slow fetch that a daemon's restart left running is ended as well, 10 minutes after the new
  daemon first sees it, and fetched again when next needed. In a day of `log` on BEAST its daemons looked 475 times and found
  nothing, so what it would end there was only tested, never seen. Two daemons that share an install folder mark their git apart. Before it deletes a light folder, a daemon now asks a remote for
  commits alone first, and waits 6 hours after a fetch that ran out of time. On BEAST such fetches had left 17 git programs
  holding about 24 GB.
