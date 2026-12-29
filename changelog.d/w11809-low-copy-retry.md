- **On Windows, the second try at removing an old Low copy keeps to the daemon's own folder** (w11809, lothsahn). Where Node cannot
  remove an old copy of a program in `tools/low`, a PowerShell call does. Under a project's worker fence that call now asks first
  whether the copy really is in the daemon's own `tools/low`, and leaves it alone if not. Read-only copies are still removed.
