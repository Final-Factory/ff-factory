- **A save no longer commits a build's own temporary settings to a worker's branch** (w11620): the game's
  `build_player.sh` writes its Burst targets into `ProjectSettings/BurstAotSettings_StandaloneWindows.json` while it
  builds, and the save of lothdesktop/slot2 (f9a559e157) put that on PR #4940 after a build was killed. A build now
  declares such files in `ff-build-temp` in the worktree's git dir, and a save takes just that change out
  (`server/buildTemp.ts`): put back to HEAD once the build is gone, left alone while it runs. A worker's own edit of the
  same file is still saved, on the branch, or on an `ff-saved/<branch>-build-<id>` side branch the commit message names
  when the two overlap.
