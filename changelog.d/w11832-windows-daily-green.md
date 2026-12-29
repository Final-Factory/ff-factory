- **Fixed the daily full-suite Windows test run** (w11832, lothsahn): fixed 19 test failures, 5 leftover temp folders,
  and a 27-minute hang across 6 shards of `.github/workflows/windows.yml`, including cross-platform bugs in
  `server/largeFiles.ts` (Windows path separators in `placeOf()` and 64-bit NTFS/ReFS inode truncation without
  `{ bigint: true }`), `server/guard.ts` (`resolveDir` on `.`), `server/testHistory.ts` (`close()` not awaiting SQLite
  worker termination), and `machine/daemon.ts` / `machine/ffuSlotsLock.ts` (`FfuSlotsAudit`'s `fs.watch` never closed
  on `shutdown()`).
