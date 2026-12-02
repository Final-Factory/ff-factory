- **The daemon's Unity bridge status readers read only plain files, and a sandbox's own status folder speaks only for its
  own project** (w7451, a follow-up of w5616's review w7444). `bridgeInfo`, `bridgeUpSince` (server/unityHang.ts) and
  `readStatusFiles`/`readStatusFilesAsync` (server/unityMcp.ts) open each `unity-mcp-status-*.json` with O_NONBLOCK and
  O_NOFOLLOW and read it only when fstat says it is a plain file of 1 MB or less: a FIFO a worker planted there stalled the
  daemon's `readFileSync` until a writer came (w7444 measured 8 s, cut by an alarm), and a link could point it at any file.
  A file in `<root>/home/editors/<sandbox>/.unity-mcp` counts only when its `project_path` is that sandbox's project, so one
  slot's worker cannot plant a newer file in its own folder that redirects another sandbox's bridge port or makes its editor
  look up. The shared folders (`<root>/home/.unity-mcp`, and `~/.unity-mcp` on macOS) get the plain-file checks but are
  otherwise read as before: every worker can still write them, so a file planted there can still redirect another sandbox's
  bridge until w5616's enforcing fence closes them on macOS and Linux. Windows keeps them open: it gets no per-slot fence
  (lothsahn: "Stop after stage 3 on Windows"). Same code on every OS; needs a daemon update.
