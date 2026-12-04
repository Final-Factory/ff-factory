- **The compile cache's port registry no longer makes a folder outside its own, or gives no port, when a junction at
  `ports.json.lock` or `ports.json` points at a folder that is gone** (w8234, Windows). Such a junction is not seen by
  lstat but is listed in its folder (measured on BEAST's ReFS). Making the lock through it made an empty folder at its
  target and gave no port that call; a junction at `ports.json` refused every rename (EPERM), so no key got a port at all.
  `machine/compileCachePorts.ts` now removes such a name by rmdir (which never follows it and refuses a regular file, so a
  live lock is never removed) before making the lock and before renaming the registry in. If a junction is planted between
  that look and the create, the folder made at its target (empty, just made) and the junction are removed and the lock is
  tried again. On Linux and macOS a dangling symbolic link was already handled (an exclusive create refuses it); tests
  cover both. Tests: `w7864CompileCache.test.ts`.
