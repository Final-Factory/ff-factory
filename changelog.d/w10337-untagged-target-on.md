- **An FFU slot's target that cargo never tagged is now removed, no longer only listed** (w10337, lothsahn): `ffuUntaggedTargetMode`
  is `on` by default. A `target.ffclean-<ms>` a failed delete left in a slot goes too, and in every pass a slot taken between the
  plan and the delete keeps its target. A target with a git clone or worktree in it that holds unsaved work stays.
