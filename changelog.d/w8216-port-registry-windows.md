- **The compile cache's port registry no longer gives two keys one sccache port in normal running (narrowed, not closed,
  after a holder crashes), and no longer drops a port on Windows when several processes allocate at once** (w8216, found by w8090 on BEAST). Two bugs in `machine/compileCachePorts.ts`:
  - The stale-lock takeover judged a fresh lock by `isLink`, whose realpath fails while the holder is deleting its lock (on
    every OS; measured on Windows). A live lock was then moved aside, two processes held the registry at once, and two keys
    could get the same port: two slots or runners on one sccache server. It is fixed by judging a fresh lock by lstat alone
    (only a regular file is a holder's; a symbolic link, and a junction, which lstat calls a folder, are still junk). The lock
    also carries a token now, read by lstat, an open that follows no link and fstat, never by realpath: a holder writes,
    moves a bad registry aside and releases only while the lock is still its own, and a lock whose token cannot be written is
    removed at once. When two waiters judge one dead lock, the second could move the first one's new live lock aside (two
    keys one port, measured by the third review): a moved lock that is still fresh (judged by its date, as ext4 reuses a freed inode number) is now put back by a hard link,
    which never replaces a lock made meanwhile.
  - On Windows the rename that writes `ports.json` failed with EPERM while another process had the file open for its
    lock-free read, and that key got no port. That rename, and making a lock name that is still being deleted, are now waited
    out within the lock's one wait (Windows only, for EPERM, EACCES and EBUSY). With no lock name there (a lock being
    deleted is not seen by lstat, measured) the refusal is retried only 4 times, so a folder that refuses new files costs about
    60 ms, not the whole wait.
  - The lock's wait now runs on a monotonic clock (performance.now; w8223): a wall clock stepped back no longer stretches
    the daemon's 500 ms wait. Lock mtimes still use the wall clock.

  Measured on BEAST with 16 processes over 400 runs: main gave a port to two keys in 4 runs and missed keys in 357; with the
  fix, 400 of 400 runs were clean (no shared port, no missed key), and 200 of 200 at the daemon's 500 ms wait. With a crashed holder's stale lock planted before
  each run, no port was shared in 530 runs, but about 14% of runs left one key without a port (main, 100 runs: 1 shared, 4 with a missed key).
  `w7864CompileCache.test.ts` now passes on Windows too. Its conf-path and macOS socket-folder expectations follow what the
  code writes (measured: sccache 0.20.1 on Windows reads the forward-slash SCCACHE_CONF), and its multi-process test reports
  a missed port as a missed port, not as one port twice. Tests: `w7864CompileCache.test.ts`.
