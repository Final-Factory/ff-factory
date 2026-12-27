- **A waiting worker's loose files are copied out and its folder freed, on m3 first** (w10897, lothsahn). The `loose` step of
  `lightFolderCap` ran as `"warn"` everywhere; the other computers follow. A folder whose name cannot be decoded now keeps the
  agent folder it is in: it was taken for one that had gone. Docs: docs/machines.md.
