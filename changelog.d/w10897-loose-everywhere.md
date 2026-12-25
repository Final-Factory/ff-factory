- **A waiting worker's loose files are copied out and its folder freed, on every computer** (w10897, lothsahn). `lightFolderCap.loose`
  is now `"on"` when unset; m3 ran it first and freed three folders. The way back is `"loose": "off"`. Docs: docs/machines.md.
