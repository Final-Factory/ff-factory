- **A link planted in the machine compile cache no longer leads a CI runner outside it** (w8297, follow-up of w8290;
  lothsahn: "file any security items as follow ups"). ci-actions' rust-cache runs the runners' sccache server, its copy
  and its trim inside a write fence on macOS and Linux; the daemon names its Landlock script for Linux runners in the
  runner cache file (`FF_COMPILE_CACHE_FENCE`). The macOS worker fence now refuses hard links to files it cannot write
  (`LINK_RULES`). Slots keep writing the cache (w8290's choice stands). Windows needed nothing (measured). Applies at each
  daemon's next update. Docs: ffu-sandboxes.md "The compile cache", worker-fence.md. Tests: `w8297LinkFence.test.ts`.
