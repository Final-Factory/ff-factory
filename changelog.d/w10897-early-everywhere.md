- **Idle waiting workers over the light folder limit now free their folders on every computer** (w10897, lothsahn).
  `lightFolderCap.early` is on by default, not on lothdesktop alone; a computer can still have its own value. A worker that
  comes back to a new folder loses seconds (measured, docs/machines.md).
