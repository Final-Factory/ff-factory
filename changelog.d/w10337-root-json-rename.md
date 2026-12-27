- **A Windows worker update no longer fails when something reads `root.json` as it is written** (w10337, lothsahn). The rename
  over it is tried again for up to 5.5 s. One such moment (EPERM) failed the Windows worker-update test in CI on 2026-12-23.
