- **The daemon's compile cache code follows no planted link and waits on no FIFO** (w8106, lothsahn; reviews 12, 13, 15, 16 and
  23 of #1907). The breaker's writes in a slot's `sccache-tmp` and the runner file `_work/.ff-compile-cache.env` are made by a
  short-lived child (`pinnedOps`) that walks its own working folder down from the worker root one level at a time (no link or
  junction, the same folder it looked at, at the real path it should have, a missing level made inside the one checked) and
  writes fresh files by name there (`wx`, then a rename): a link planted at the name is replaced, never written through, and a
  worker swapping a folder for a link or a junction mid-write gets nothing out of the root. The reads of
  `.ff-compile-cache.env`, `.runner`, `ports.json`, the sccache stamp and the program open with `O_NONBLOCK | O_NOFOLLOW` and
  read only a regular file (`readRegularFile`). The check of the daemon's sccache copy walks at most 64 entries and 8 folders
  deep, hashes each file only at the size the walk saw, and is remembered until a name, size, mtime, inode or ctime there
  changes. `tree` refuses a copy holding a link (python, rust, uv, gh). The copy's folder and `tools` must be real folders (a link or a junction there is refused, never walked), and the port registry's lock is looked at with lstat and never linked back (a lock planted as a link is removed, its target untouched). Tests: `machine/w8106DaemonFsHardening.test.ts` (on Windows too).
