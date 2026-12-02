- **A Unity bridge status read stops at 1 MB + 1 byte read, not at the size it saw first** (w5616, review w7453 of #1820,
  P3). `readStatusText` and `readStatusTextAsync` (server/unityHang.ts) checked the 1 MB cap once, at `fstat`, and then read
  to the end of the file, so a status file a worker kept appending to after the check was read past 1 MB. They now read in
  64 KB chunks up to 1 MB + 1 byte (`readCappedSync`, `readCappedAsync`) and refuse the file when it holds more. Same code
  on every OS; needs a daemon update.
- **Windows gets no per-slot fence** (lothsahn: "Stop after stage 3 on Windows"). The daemon's line for `slot_fence` on
  Windows, and docs/worker-fence.md and docs/machines.md, no longer promise a "stage 4" there; the setting does nothing on
  Windows. docs/worker-fence.md also notes that on macOS and Linux the enforcing fence must first move a worker's own
  `unity-slot run` editor's status out of the shared `.unity-mcp` folder (review w7671 of #1840).
