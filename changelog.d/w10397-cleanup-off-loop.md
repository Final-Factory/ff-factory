- **The clean-up pass no longer stops the daemon while it looks for running programs** (w10397, lothsahn). On LothDesktop
  (2026-12-23, disk at 100%) the daemon stood still for 25.7 s, almost all of it in realpath. Before each removal, and for player slots,
  worktrees, editors and the Library seed, the pass resolved the same folder again for every running process, on the daemon's event
  loop. It now resolves each folder once, off the loop (`procNaming`, `runsFromDir` and `cargoTargetRunners`).
