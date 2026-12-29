- **A light agent folder kept only for where its repositories are can now be deleted, behind a setting that ships as `warn`** (w11526,
  lothsahn). A bare repository, a clone inside another or a linked worktree keeps such a folder even when all in it is saved. With
  `lightFolderCap.placed` `"on"` the folder goes once each of them is checked as saved, no clone elsewhere borrows from it and nothing
  changed or runs in it. Unset is `"warn"`: nothing is deleted, as before. `"warn"` or `"off"` puts it back from the next delete on, and a
  computer whose stale-output clean-up is on dry-run deletes nothing for it. Dry-run no longer hides what the look would come to.
