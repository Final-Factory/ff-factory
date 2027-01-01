- **Every game an agent starts is told to stay off Steam** (w11878, lothsahn: "Yes, stop agents syncing to the steam cloud
  entirely. It's why my steam cloud filled up"). `FFU_NO_STEAM=1` and `FF_NO_STEAM=1` (`shared/noSteam.ts`) are in every
  agent's shell, the machine daemon's own environment, timed runs, long and nightly runs, broker players and sandbox editors,
  on Windows, macOS and Linux, and pass every environment allow-list. No exception and no switch: runs that need Steam stop
  working (docs/machines.md "Agents' games stay off Steam" lists them). A program started for a person gets neither: `ff-leftovers
  launch`, the Steam client the daemon starts, the tray. Needs a portal deploy, then each computer's daemon update.
