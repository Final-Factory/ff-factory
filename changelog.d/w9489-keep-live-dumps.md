- **A Dev Drive machine keeps the live kernel dump of its next hang** (w9489, lothsahn: "Dig in and let me know what
  happened."). LothDesktop's V: Dev Drive froze on 2026-12-16 and Windows' ResourceTimeout live dump, the one record of what
  held the lock, was refused for lack of a slot (one full live dump by default, already used). `devdrive.ps1 ensure` now sets
  Windows to keep 3 full live dumps, at most one per component a day, in `<host folder>\livedumps`, and the new
  `ffsb-helper-livedumps` task keeps the newest per component there (at boot and daily). Updates install it the way they
  install the dedup tasks. Tests: devdrive.test.ts (the plan, the prune rule, the prune on files, the system drive refused),
  helperAsks.test.ts.
