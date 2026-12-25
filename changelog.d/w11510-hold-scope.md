- **A computer's hold can cover agents only and leave its CI runners running** (w11510, lothsahn). A hold always stopped the
  computer's CI runners too. `hold_machine` and `update_work hold` now take `scope`: `everything` (the default, as before) or
  `agents`, which sends no agent work there while the runners go on at the `ci_runners` counts. Holding again with a scope
  changes a hold already in force without lifting it. `list_machines`, the hold's read-back and `ci_runners` show the scope,
  and a stopped runner names the hold, or the computer's pause, that stopped it.
