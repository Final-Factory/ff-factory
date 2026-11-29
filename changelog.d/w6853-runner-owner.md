- **Which CI runners are each daemon's, warn-only** (w6853): on a machine with several FF Factory instances (BEAST:
  Final Factory, light-tree, left-to-solve), every daemon rewrites every runner's `.env` temp folders and may pause or
  restart another instance's runners. Each daemon now works out which runners are its own (`machine/runnerOwner.ts`: under
  its `<root>/ffu-runners`, a bench hook naming its root, `daemon.json` `ownRunners`, or hookless outside every
  `ffu-runners` folder on the main install) and says once in its log each runner it would leave alone, while still
  managing it as before. A later PR enforces it. Needs a daemon update.
