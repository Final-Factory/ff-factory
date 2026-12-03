- **A failed `unity-slot run` no longer blames a harmless Low compiler server** (w6857): the advice and the daemon's sweep
  share one test (`isStrayLowServer`), so a Low Roslyn server running through the worker root's Unity junction (its own
  pipe, which no Medium Unity reaches) is neither named nor ended; only one on an install's own path is. With Low
  integrity off, Windows daemons now log once a minute, warn-only, each stray Low server they would end or spare (spared
  while a Low Unity of its install may be building); they end nothing yet.
