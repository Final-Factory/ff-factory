- **Git helpers that nothing waits for any more are looked for on every worker** (w11147): `FF_ABANDONED_GIT=off|log|end`,
  default `log`, which only writes what it would end or delete. Before it deletes a light folder, a daemon now asks a remote for
  commits alone first, and waits 6 hours after a fetch that ran out of time. On BEAST such fetches had left 17 git programs
  holding about 24 GB.
