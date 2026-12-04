- **ffu's post-merge watch reads culprit.yml and tells the ops people the moment ffu main goes red** (w8162, lothsahn:
  "Make ffu main's automatic revert fast"). ffu's culprit bisect moved out of ci.yml into culprit.yml (an early stage
  beside the Windows test leg, outside ci.yml's batch group on main); the watch reads the `culprit` job of both workflows
  (`ffuPostMerge.culpritWorkflow`, default `culprit.yml`), and on a ci.yml run's first red leg sends the ops people one
  `[ffu main RED]` notice per run attempt, never muted by the culprit hold. docs/intake.md, "ffu post-merge reverts".
