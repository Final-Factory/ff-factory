- **Every Final Factory (FF1) editor and player FF Factory starts for an agent carries `-ffNoSteam`** (w11878, lothsahn: "Yes,
  stop agents syncing to the steam cloud entirely. It's why my steam cloud filled up"). `machine/steamOff.ts` adds the game's
  own argument to sandbox editors, a Unity or FF1 binary under `unity-slot run`, players-broker players and timed players, on
  Windows, macOS and Linux. No exception, no switch; the players broker refuses (403) arguments that ask for Steam.
- A player launch no longer starts the Steam client first (w6727's automatic start); a person's own `steam_start` is unchanged.
- `read_rules saves` no longer says `FF_GAME_DATA_DIR` keeps a game out of Steam Auto-Cloud: it does not.
