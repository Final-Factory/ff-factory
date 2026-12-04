- **The compile cache's port registry never makes anything through a link at `ports.json.lock`, and a junction at
  `ports.json` whose target is gone no longer stops new ports** (w8234, Windows). On BEAST's ReFS such a junction is not
  seen by lstat but is listed in its folder. An exclusive create of the lock followed it and made a folder at its target,
  and a junction at `ports.json` refused every rename (EPERM), so no new key got a port, call after call.
  `machine/compileCachePorts.ts` now writes the lock under a random name of its own and hard-links it into place: a link
  never follows one at its new name (a junction or symbolic link there answers EEXIST), and a dangling one is then removed
  by rmdir. A link at `ports.json` whose target is gone is removed with rmdir only (it never follows a link and refuses a
  regular file, so a live registry is never removed), under the lock before the read and before the rename. The registry's
  temp file has a random part too. Tests: `w7864CompileCache.test.ts`, on every OS; NTFS shapes are mocked.
