- **A link planted in the machine compile cache no longer leads a CI runner outside the job's own folders** (w8297, follow-up of w8290;
  lothsahn: "file any security items as follow ups"). ci-actions' rust-cache runs the runners' sccache server, its copy
  and its trim inside a write fence on macOS and Linux (the server may still write the job's own folders, any job's, through a link re-planted while it runs; its own code
  runs unfenced anyway; a hard link a worker still holds gives it nothing it could not write already); the daemon names its Landlock script for Linux runners in the
  runner cache file (`FF_COMPILE_CACHE_FENCE`). The macOS worker fence now refuses hard links to files it cannot write
  (`LINK_RULES`). Slots keep writing the cache (w8290's choice stands). Windows has no runner fence: a Low worker can move a Medium-made link into the cache (measured), a route inside the runner-port one lothsahn accepted in w8219, which covers it (their words of 2026-12-04 and on w8290, recorded on w8297 on 2026-12-05). Applies at each
  daemon's next update. Docs: ffu-sandboxes.md "The compile cache", worker-fence.md. Tests: `w8297LinkFence.test.ts`.
