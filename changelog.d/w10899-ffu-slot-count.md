- **How many ffu build slots a computer has is a live setting** (w10899, lothsahn). `machine_settings` takes setting
  `ffuBuildSlots`, 1 to 4 or `default` (4), on any computer. It holds without a restart and survives restarts, updates and
  reinstalls; an offline computer gets it when it links. Lowered: slots above the count go to nobody, a held one finishes
  first, and the daemon saves its unsaved work and deletes its folder. Raised: the slots come back at the next takes. The
  read-back and `list_machines` show the count set and the count in use, and say when they differ. Docs: ffu-sandboxes.md.
