- **Idle waiting workers over the light folder limit now free their folders, on lothdesktop first** (w10897, lothsahn). The
  `early` step of `lightFolderCap` ran as `"warn"` everywhere; it is on for lothdesktop, the other computers follow, and it
  can be set per computer. Docs: docs/machines.md.
