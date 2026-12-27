- **The clean-up keeps a file saved in a game player build, whatever the build's folder is called** (w11712, lothsahn; found by w11710's
  review of w11706). `player-abc/notes.md` or `ff.app/results/run1.csv` went with the build under the idle, finished and old-build rules,
  because the shared check knew such folders only by the name `build`. It now knows a player build by what is in it, and skips what the build
  itself writes, `AgentKit/` and `Localization/*.csv` included, so a plain build still goes. The old-build plan asks the check too, so a list-only
  pass names no build that would stay. The saved-files tests of w11652 and w11706 now run on Windows on pull requests. No setting changed.
