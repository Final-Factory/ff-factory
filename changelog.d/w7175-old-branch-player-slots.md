- **Guard: the player refusals say what to do on a branch without the players broker (w7175).** On a branch cut from an
  old master, scripts/nightly/player_slots.py predates the players broker (w6699) and ignores FF_PLAYER_BROKER=1, so a
  fenced worker's `launch` failed with "the slot pool failed: PermissionError(13, ...)" and nothing said why (w7162,
  w6875, w6535, w6645, w6690). Both player refusals (checkPlayerLaunch, checkScriptPlayerLaunch) now name the route that
  worked: `git show` origin/master's player_slots.py and daemon_rpc.py into `$TMPDIR/ps/nightly` and `$TMPDIR/ps/bench`,
  then `python $TMPDIR/ps/nightly/player_slots.py launch --detach --sha <label> <build folder> -- <args>`. They also warn
  that a wait loop grepping player.log for 'Crash' matches the normal '[CrashReport]' startup line.
