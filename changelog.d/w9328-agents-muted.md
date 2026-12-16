- **Games that workers start are silent by default** (w9328, ben: "keep agent runs there muted"). Workers start with
  `FFU_MUTE=1`, `FF_MUTE=1` and `SDL_AUDIO_DRIVER=dummy` (for `ffu --audio`, which ignores `FFU_MUTE`). FFU's window opens no sound device under `FFU_MUTE` (`ffu-client` sound.rs) and the
  `ffu` processes its tests start inherit it, so a worker's `ci_local` or FFU drive no longer plays the game's music and
  sounds on the computer's speakers; before, each worker had to remember `FFU_MUTE`. Sandbox editors the daemon starts
  get `FF_MUTE=1` too (fenced ones included), and so do the players the daemon's players broker starts; FF1's players
  and editors go silent under it once the game repo's AudioController reads it (Final-Factory/FinalFactory#4763). A
  worker that must hear a game sets it to `0` for that command. Tests: `machineUnityMcp.test.ts`,
  `testHistorySlot.test.ts`, `playersBroker.test.ts`.
