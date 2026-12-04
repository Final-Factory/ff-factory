- **The compile cache's port registry no longer drops a port on Windows when several processes allocate at once** (w8216,
  found by w8090 on BEAST). Under the lock, the rename that writes `ports.json` failed with EPERM while another process held
  the file open for its lock-free read, and that key got no sccache port (its build then ran without the cache). The rename,
  and a lock name still being deleted, are now waited out like a held lock (Windows only; EPERM, EACCES and EBUSY). Two keys
  never shared a port: the failed rename wrote nothing. Measured on BEAST: 8 processes allocating at once lost a port in 13
  of 20 runs before, 0 of 30 after. `w7864CompileCache.test.ts` passes on Windows too: its conf-path and macOS socket-folder
  expectations follow what the code writes (sccache 0.20.1 on Windows reads the forward-slash SCCACHE_CONF, measured), and its
  multi-process test now names a missed port as one instead of as "one port twice". Tests: `w7864CompileCache.test.ts`.
