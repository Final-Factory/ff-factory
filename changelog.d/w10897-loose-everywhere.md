- **A waiting worker's loose files are copied out and its folder freed, on every computer** (w10897, lothsahn). `lightFolderCap.loose`
  is now `"on"` when unset; m3 ran it first and freed three folders. The way back is `"loose": "off"`. Docs: docs/machines.md.
- **The check for unpushed commits can read a clone of every branch on Windows** (w10897). A worktree of a bare ffu clone has 2,900
  branches, and the check named each on one command line, which is longer than Windows allows: it said "its unpushed commits
  could not be read" each time. It now asks in parts, and says so again if a ref moves between them. Such a folder still stays
  while its worker waits (a bare clone inside it), or while it holds commits its remotes lack.
