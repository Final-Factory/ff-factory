- **ffu CI runners outside `<root>/ffu-runners` are said, warn-only** (w7019): every machine's daemon, on Windows, macOS
  and Linux, now looks every 10 minutes at the ffu runners it owns and logs once a `runner units:` line for each one
  installed outside `<root>/ffu-runners/<name>` (BEAST's `C:\Users\rydin\ffu-runner`), naming the folder a re-place would
  make. It changes nothing; the re-place is a later stage. Needs a daemon update.
