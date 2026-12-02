- **A batch culprit's revert is a pull request FF Factory opens and merges on green, in the game repo and ffu alike**
  (w7754; lothsahn: "Do what you think is best. Be consistent for FF1 and FFU"). When the game repo's master batch or ffu's
  post-merge checks name the merge that broke a branch, `server/batchRevert.ts` opens GitHub's revert of that PR (GraphQL
  `revertPullRequest`, once per culprit PR) and merges it with `--match-head-commit` once its checks are green. Red, closed,
  conflicting, a refused merge or checks pending past 3 hours go to the ops people, once. The culprit's request no longer
  reverts by hand: its brief says FF Factory reverts it in #R and the request re-lands the fix; it reverts by hand only when
  the revert could not be opened (the reason is in its brief) or the ops people are told it could not merge. ffu's watch
  reads a new verdict, `named`, from `postmerge_culprit.py --name-only` (ffu's own change follows its pause); its old
  `reverted` route stays until then. docs/intake.md, "Reverting a batch culprit". Needs a portal deploy.
