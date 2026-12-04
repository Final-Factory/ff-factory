- **The compile cache's port registry no longer makes the lock through, or gives no port because of, a junction at
  `ports.json.lock` or `ports.json` whose target is gone** (w8234, Windows). On BEAST's ReFS such a junction is not seen
  by lstat but is listed in its folder; an exclusive create of the lock followed it, made a folder at its target and gave
  no port that call, and a junction at `ports.json` refused every rename (EPERM), so no new key got a port, call after
  call. `machine/compileCachePorts.ts` now removes such a name with rmdir only (it never follows a link and refuses a
  regular file, so a live lock or registry is never removed) before making the lock, under the lock before reading the
  registry, and before renaming it in; a lock that is not a regular file once made is dropped and tried again. A junction
  planted between that look and the create still leaves the empty folder made at its target (it is never removed: it may
  be someone else's). NTFS, where lstat may call such a junction a link or a folder, is covered by mocked tests only. On
  Linux and macOS an exclusive create already refused a dangling symbolic link; the tests assert each OS's answer.
  Tests: `w7864CompileCache.test.ts`.
