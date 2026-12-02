- **A Unity bridge status read stops at 1 MB + 1 byte read, not at the size it saw first** (w5616, review w7453 of #1820,
  P3). `readStatusText` and `readStatusTextAsync` (server/unityHang.ts) checked the 1 MB cap once, at `fstat`, and then read
  to the end of the file, so a status file a worker kept appending to after the check was read past 1 MB. They now read in
  64 KB chunks up to 1 MB + 1 byte (`readCappedSync`, `readCappedAsync`) and refuse the file when it holds more. Same code
  on every OS; needs a daemon update.
