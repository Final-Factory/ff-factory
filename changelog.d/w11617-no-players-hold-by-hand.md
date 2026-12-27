- **A computer's no-game-players hold also refuses a player started by hand** (w11617, lothsahn). The hold (add_machine
  `no_players`; m3 has it by default) only kept placed work away, so a worker on that computer could still start a player.
  Now its guard refuses every command that starts a built player or an FFU client, names the hold, and says what still works:
  the Unity editor, builds, tests, headless FFU and stopping a player. macOS `open` of the game is refused under this hold and
  under `noGpuWork`, which let it through. A hold set in the main portal or a project's portal stands for the workers of both.
  Needs the portals and the computer's daemons deployed.
