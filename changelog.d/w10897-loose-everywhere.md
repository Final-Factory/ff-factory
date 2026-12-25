- **A waiting worker's loose files are copied out and its folder freed, on every computer** (w10897, lothsahn). `lightFolderCap.loose`
  is now `"on"` when unset; m3 ran it first and freed three folders. The way back is `"loose": "off"`. Docs: docs/machines.md.
- **A clone of every branch no longer keeps its agent folder for good on Windows** (w10897). A bare clone of ffu has 2,900 branches,
  and the check for unpushed commits named each on one command line, which is longer than Windows allows: it said "its unpushed
  commits could not be read" each time. It now names only the branches the remote does not list.
