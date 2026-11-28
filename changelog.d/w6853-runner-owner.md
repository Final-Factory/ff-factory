- **A daemon changes only its own instance's CI runners** (w6853): on a machine with several FF Factory instances (BEAST:
  Final Factory, light-tree, left-to-solve), each daemon used to rewrite every runner's `.env` temp folders, and could pause
  or restart another instance's runners. Now the runner temp folders, the bench pause and the Linux runner units act only
  on a runner under the daemon's own `<root>/ffu-runners`, whose bench hook names its worker root, or listed in its
  `daemon.json` `ownRunners`; every other runner is said once and left alone (`machine/runnerOwner.ts`). Needs a daemon update.
