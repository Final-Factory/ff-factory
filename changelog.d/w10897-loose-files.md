- **A few loose files no longer have to keep a waiting worker's folder** (w10897, lothsahn). The new
  `lightFolderCap.loose` setting copies a waiting worker's files outside any repository to its temp folder, tells the
  worker where they are, and lets the folder go. It starts as `"warn"`, which only journals what would be copied. `early`
  (stopping an idle worker's process so that its folder can go) is on for lothdesktop now, and both can be set per computer. A folder too deep to search no longer keeps a waiting worker's folder; one that cannot be read still does. Docs: docs/machines.md.
