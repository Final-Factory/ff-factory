- **The daemon's compile cache code follows no planted link and waits on no FIFO** (w8106, lothsahn; reviews 12, 13, 15, 16 and
  23 of #1907). The breaker's writes in a slot's `sccache-tmp` and the runner file `_work/.ff-compile-cache.env` check every
  folder from the worker root down (no link or junction, the real path where it should be: `ownFolderUnder`) and write fresh
  files (`wx`, then a rename), so a link planted at the name is replaced, never written through. The reads of
  `.ff-compile-cache.env`, `.runner`, `ports.json`, the sccache stamp and the program open with `O_NONBLOCK | O_NOFOLLOW` and
  read only a regular file (`readRegularFile`). The check of the daemon's sccache copy walks at most 64 entries and 8 folders
  deep, hashes each file only at the size the walk saw, and is remembered until a name, size, mtime, inode or ctime there
  changes. Tests: `w8106DaemonFsHardening.test.ts`.
