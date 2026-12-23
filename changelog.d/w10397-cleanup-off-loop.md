- **The clean-up pass no longer stops the daemon while it looks for running programs** (w10397, lothsahn). On LothDesktop
  (2026-12-22 to 2026-12-23) the daemon's stall log holds a block of 6.6 s in this look-up. Before each removal, and for player
  slots, worktrees, editors and the Library seed, the pass resolved the same folder again for every running process, on the
  daemon's event loop. It now resolves each folder once, off the loop (`procNaming`, `runsFromDir` and `cargoTargetRunners`).
