- **The compile cache's port registry no longer gives two keys one sccache port, and no longer drops a port on Windows when
  several processes allocate at once** (w8216, found by w8090 on BEAST). Two bugs in `machine/compileCachePorts.ts`:
  - The stale-lock takeover judged a fresh lock by `isLink`, whose realpath fails while the holder is deleting its lock (on
    every OS; measured on Windows). A live lock was then moved aside, two processes held the registry at once, and two keys
    could get the same port: two slots or runners on one sccache server. It is fixed by judging a fresh lock by lstat alone
    (a link or junction still counts as junk). The lock also carries a token now: a holder writes and releases only while the
    lock is still its own, so a takeover after lockStaleMs costs a port this time and never gives one twice.
  - On Windows the rename that writes `ports.json` failed with EPERM while another process had the file open for its
    lock-free read, and that key got no port. That rename, and making a lock name that is still being deleted, are now waited
    out within the lock's one wait (Windows only, for EPERM, EACCES and EBUSY).

  Measured on BEAST with 16 processes over 400 runs: main gave a port to two keys in 4 runs and missed keys in 357; with the
  fix, 0 runs shared a port and 1 to 4 runs missed keys, all from lock-wait timeouts while the machine was loaded.
  `w7864CompileCache.test.ts` now passes on Windows too. Its conf-path and macOS socket-folder expectations follow what the
  code writes (measured: sccache 0.20.1 on Windows reads the forward-slash SCCACHE_CONF), and its multi-process test reports
  a missed port as a missed port, not as one port twice. Tests: `w7864CompileCache.test.ts`.
