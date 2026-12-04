- **The compile cache's port registry is no longer locked for good by a junction at its lock, and no longer begins again
  from the bottom of the pool when its file is swapped during a read** (w8232, w8233; found by w8216's reviews). In
  `machine/compileCachePorts.ts`:
  - A junction at `ports.json.lock` whose target folder became a file is no entry to lstat (ENOENT on BEAST's ReFS) while
    making the lock answers EEXIST, so no new key got a port again. Such a name, listed in its folder but not lstat-able, is
    now removed with rmdir, which removes the junction and keeps its target (measured); rmdir refuses a regular file, so a
    live lock is never removed by it. A dangling symbolic link on Linux and macOS was already removed as junk; a test now
    covers it.
  - A registry refused while lstat still calls it a regular file (a rename landing between the look and the open, or on
    Windows a realpath that failed for a moment) is read up to 3 times, then judged unreadable (no new port while it stays so, a key this process already knows keeps its last one; on Windows a file whose realpath fails for good
    stays unreadable, where before it was moved aside),
    never bad: a bad registry is moved aside, which handed every port out again over sccache servers still running.
    Measured on BEAST: 150 storms of 16 processes left no `.bad-` file before or after the change.
  Tests: `w7864CompileCache.test.ts`.
