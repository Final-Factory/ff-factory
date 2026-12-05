- **The slots write the machine's Rust compile cache under `sharedLock` on too** (w8290, lothsahn 2026-12-05: "Fix the
  caches and just make them work"). `cache/sccache` leaves the locked list (`SHARED_LOCK_CACHE_DIRS` keeps only
  `sccache-ports`) and joins the workers' cache children, so on BEAST, biscuit and LothDesktop a slot's sccache is READ_WRITE
  instead of reading only (measured before: every slot there said "is locked" and the folder did not grow). On Windows a
  folder an earlier "on" labelled Medium, entries and all, is walked Low once (links skipped). The runners' side of the link
  risk lothsahn accepted is fenced by w8297. A slot that still cannot write the folder says "is not writable from this slot".
  Docs: ffu-sandboxes.md "The compile cache", worker-root.md, worker-install.md. Tests: sharedLock, w7864CompileCache.
