- **A batch culprit's revert is a pull request FF Factory opens and merges on green, in the game repo and ffu alike**
  (w7754; lothsahn: "Do what you think is best. Be consistent for FF1 and FFU"). When the game repo's master batch or ffu's
  post-merge checks name the merge that broke a branch, `server/batchRevert.ts` opens GitHub's revert of that PR (GraphQL
  `revertPullRequest`, once per culprit PR) and merges it with `--match-head-commit` once its checks are green; a merge
  refusal that passes (base moved, a check not reported yet, a 5xx) is tried again, 5 times in all. Red, closed,
  conflicting or a final refusal go to the ops people once and to the culprit's request, which is unblocked or reopened to
  revert by hand; checks pending past 3 hours go to the ops people only. The culprit's request no longer reverts by hand
  otherwise: its brief says FF Factory reverts it in #R and the request re-lands the fix. ffu's watch
  reads a new verdict, `named`, from `postmerge_culprit.py --name-only` (ffu's own change follows its pause); its old
  `reverted` route stays until then. docs/intake.md, "Reverting a batch culprit". Needs a portal deploy.
